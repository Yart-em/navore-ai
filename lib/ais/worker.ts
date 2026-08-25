import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { routeBetween, RoutingError } from "@/lib/engine/routing";
import { greatCircleNm } from "@/lib/engine/routing";
import { matchPortCode, isRoutingPortCode } from "@/lib/engine/matching/candidates";
import { coordsForCode, gazetteerCached } from "@/lib/engine/matching/gazetteer";
import { resolvePlace } from "@/lib/engine/matching/resolve-place";
import { AisNotConfigured, defaultProvider, type AisProvider, type PositionFix } from "./provider";
import { inferCall, shouldCloseCall, warmPortCallIndex } from "./port-calls";
import { assessBallast } from "./ballast";

/**
 * AIS position layer (SOW F4: "AIS ballast/idle inference"). Two jobs:
 *   1. persist the latest fix per vessel;
 *   2. CHECK the ledger's claimed open position against the fix — a vessel
 *      claiming "open Santos ppt" while sitting off Cape Town is not open in
 *      Santos. The verdict rides on routing-engine distance, never a guess.
 */

export type Verdict = "consistent" | "stale" | "contradicts";

/** Verdict bands (nm between the fix and the claimed port). */
export function verdictFor(distanceNm: number, claimedAgeDays: number): Verdict {
  if (claimedAgeDays > 21) return "stale"; // the claim itself is old regardless of the fix
  if (distanceNm > 300) return "contradicts";
  return "consistent";
}

export interface PositionCheck {
  imo: number;
  claimed_port: string | null;
  claimed_at: string | null;
  distance_nm: number | null;
  verdict: Verdict;
  note?: string;
}

/** Distance from a fix to a claimed port — routing engine first, great-circle
 *  floor. X55.10: the port's COORDINATES are the gazetteer's (warm index; the
 *  demoted baseline covers artifact-era codes) — the artifact answers only
 *  routability now. A gazetteer-only claimed code routes by coordinate-snap
 *  (X42.33n) instead of throwing "unknown to the artifact". */
export function distanceFixToPort(fix: { lat: number; lon: number }, claimedPortCode: string): number {
  const coords = coordsForCode(gazetteerCached(), claimedPortCode);
  if (!coords) throw new Error(`claimed port ${claimedPortCode} unknown to the gazetteer and the alias baseline — no fix-vs-claim distance, never a guessed position (X55.10)`);
  try {
    return routeBetween(
      { lat: fix.lat, lon: fix.lon },
      isRoutingPortCode(claimedPortCode) ? claimedPortCode : { ...coords, code: claimedPortCode },
    ).distance_nm;
  } catch (e) {
    if (e instanceof RoutingError) {
      // fix far offshore or snap-capped: the great circle is the honest floor
      return greatCircleNm([fix.lat, fix.lon], [coords.lat, coords.lon]);
    }
    throw e;
  }
}

export interface AisStats {
  imos_tracked: number;
  fixes: number;
  checks: number;
  consistent: number;
  stale: number;
  contradicts: number;
  port_calls: number;
  ballast_assessments: number;
  ballast_contradictions: number;
  errors: string[];
  not_configured: boolean;
  /** X42.35(d): explicit = the caller named the fleet (a pricing run's
   *  candidates); claim-derived = the standing union (voyages, survivors,
   *  open-tonnage claimants) */
  subjects: "explicit" | "claim-derived";
  /** golden-QA loop-3 residual #1 / X49.4 — set ONLY on a pro-tier batch:
   *  imos the vendor ANSWERED whose fix carries neither draught nor
   *  destination. The lane's pro-poll excludes them from the run's remaining
   *  slices (answered_empty) — a hull whose answer landed without the
   *  pro-carried fields would otherwise stay "missing draught" forever and
   *  be re-asked every slice while hundreds never get asked. */
  answered_empty_imos?: number[];
  /** golden-QA loop 3 final (the dark-hull relight) — set ONLY on a pro-tier
   *  batch, same doctrine as answered_empty_imos: WHO answered (a fix back,
   *  any fields). The lane's relight cohort counts asked-minus-answered as
   *  vendor-dark misses (no current transmission) — named, counted into the
   *  run's answered_empty set, never re-asked this chain. The cron's
   *  claim-derived path never carries it. */
  answered_imos?: number[];
}

/** X42.35(d): which fleet a batch polls. An explicit set (a pricing run's
 *  candidate imos) is polled EXACTLY — the claim-derived union does not widen
 *  it. Deduped, positive ints only, capped at limit. Pure, so the mode split
 *  is pinnable without the vendor. */
export function subjectsForRun(
  explicit: number[] | undefined,
  derived: number[],
  limit: number,
): { tracked: number[]; mode: "explicit" | "claim-derived" } {
  if (explicit != null && explicit.length > 0) {
    const seen = new Set<number>();
    const out: number[] = [];
    for (const i of explicit) {
      if (!Number.isInteger(i) || i <= 0 || seen.has(i)) continue;
      seen.add(i);
      out.push(i);
    }
    return { tracked: out.slice(0, limit), mode: "explicit" };
  }
  return { tracked: derived.slice(0, limit), mode: "claim-derived" };
}

export async function runAisBatch(provider?: AisProvider, limitImos = 200, opts: { imos?: number[]; pro?: boolean } = {}): Promise<AisStats> {
  provider = provider ?? (await defaultProvider());
  const db = supabaseAdmin();
  const explicitMode = opts.imos != null && opts.imos.length > 0;
  const stats: AisStats = { imos_tracked: 0, fixes: 0, checks: 0, consistent: 0, stale: 0, contradicts: 0, port_calls: 0, ballast_assessments: 0, ballast_contradictions: 0, errors: [], not_configured: false, subjects: explicitMode ? "explicit" : "claim-derived" };

  // vessels of interest: recent open-tonnage evidence
  const { data: ev } = await db
    .from("evidence")
    .select("imo, payload, observed_at")
    .eq("fact_type", "open_tonnage")
    .eq("quarantined", false)
    .not("imo", "is", null)
    .order("observed_at", { ascending: false })
    .limit(2000);

  const latestClaim = new Map<number, { port: string | null; at: string }>();
  for (const r of ev ?? []) {
    const imo = r.imo as number;
    if (!latestClaim.has(imo)) {
      const loadText = (r.payload as { load_port?: string })?.load_port;
      let port = matchPortCode(loadText) ?? null;
      // X42.33(n): the gazetteer deep-resolve on an artifact miss — a real
      // UN/LOCODE never reads as unverifiable again
      if (port == null && loadText) {
        try {
          const deep = await resolvePlace(db, loadText);
          if (deep.code) port = deep.code;
        } catch { /* the sync answer stands — the miss was already the behavior */ }
      }
      latestClaim.set(imo, { port, at: r.observed_at as string });
    }
  }
  const derived: number[] = [];
  // X42.35(d): an explicit fleet (a pricing run's candidates) is polled
  // EXACTLY — the voyages/survivors/claims union does not widen it. The claim
  // scan above still ran, so explicit hulls with open-tonnage claims keep
  // their verdicts.
  if (!explicitMode) {
    // X5.2 watched-fleet PRIORITY: active voyages first (contractual ETAs),
    // then funnel survivors, then open-tonnage claimants — the cap slices the
    // tail, never the voyages (bug-bounty MEDIUM).
    const { data: activeVoyages } = await db
      .from("voyages")
      .select("vessel_imo")
      .neq("status", "complete")
      .not("vessel_imo", "is", null)
      .limit(500);
    for (const v of activeVoyages ?? []) {
      const imo = v.vessel_imo as number;
      if (!derived.includes(imo)) derived.push(imo); // one vessel, two active voyages = one poll, not two (credits are metered)
    }
    const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
    const { data: survivors } = await db
      .from("matching_candidates")
      .select("imo")
      .not("imo", "is", null)
      .gte("created_at", weekAgo)
      .limit(500);
    for (const s of survivors ?? []) {
      const imo = s.imo as number;
      if (!derived.includes(imo)) derived.push(imo);
    }
    for (const imo of latestClaim.keys()) {
      if (!derived.includes(imo)) derived.push(imo);
    }
  }
  const { tracked } = subjectsForRun(opts.imos, derived, limitImos);
  stats.imos_tracked = tracked.length;
  if (!tracked.length) return stats;

  // X14.2 support reads (all three are error-checked — a swallowed failure
  // would silently null every ballast ratio this run)
  const { data: draftRows, error: draftErr } = await db.from("vessels").select("imo, summer_draft_m").in("imo", tracked);
  if (draftErr) stats.errors.push(`vessels summer-draft read: ${draftErr.message}`);
  const summerDraftByImo = new Map<number, number | null>((draftRows ?? []).map((v) => [v.imo as number, (v.summer_draft_m as number | null) ?? null]));
  const { data: activeVoyageRows, error: voyageErr } = await db.from("voyages").select("vessel_imo, status").in("vessel_imo", tracked).neq("status", "complete");
  if (voyageErr) stats.errors.push(`voyages read: ${voyageErr.message}`);
  const voyageByImo = new Map<number, { status: string }>();
  for (const v of activeVoyageRows ?? []) {
    if (!voyageByImo.has(v.vessel_imo as number)) voyageByImo.set(v.vessel_imo as number, { status: v.status as string });
  }
  const { data: lastCalls, error: callsErr } = await db.from("port_calls").select("imo, last_seen_at").in("imo", tracked).order("last_seen_at", { ascending: false }).limit(2000);
  if (callsErr) stats.errors.push(`port_calls read: ${callsErr.message}`);
  const lastCallAtByImo = new Map<number, string>();
  for (const c of lastCalls ?? []) {
    if (!lastCallAtByImo.has(c.imo as number)) lastCallAtByImo.set(c.imo as number, c.last_seen_at as string);
  }

  let fixes: PositionFix[] = [];
  try {
    // golden-QA loop 2: an explicit fleet may be polled at PRO tier outright —
    // the lane's enrich phase buys draught/destination/ETA for its own lane
    // cohort (the basic tier carries no draught at all, and the voyage-only
    // pro top-up below was never meant for a pricing cohort). The cron's
    // claim-derived mode stays basic + voyage pro top-up, unchanged.
    const batch = await provider.latestPositions(tracked, opts.pro ? { pro: true } : undefined);
    fixes = batch.fixes;
    stats.errors.push(...batch.errors); // per-vessel failures are loud, never swallowed
    // X14.2: draught is pro-only (`current_draught`, 3 credits/call). It goes
    // to the vessels whose ballast state is a LIVE question — active voyages
    // — never fleet-wide (credit doctrine; the batch already says where it
    // spends). Pro fixes merge into the basic ones by imo.
    const voyageImos = [...voyageByImo.keys()].filter((i) => tracked.includes(i));
    // proIncluded providers (ShipFinder): the single call already carries
    // draught — a second pass buys nothing but rate-limit hits (X22a).
    // opts.pro likewise: the fleet was JUST polled at pro tier — a top-up
    // buys nothing (golden-QA loop 2, same doctrine).
    const proIncluded = (provider as { proIncluded?: boolean }).proIncluded === true;
    if (voyageImos.length && !proIncluded && !opts.pro) {
      const pro = await provider.latestPositions(voyageImos, { pro: true });
      stats.errors.push(...pro.errors);
      const byImo = new Map(fixes.map((f) => [f.imo, f]));
      for (const pf of pro.fixes) {
        if (byImo.has(pf.imo)) {
          const cur = byImo.get(pf.imo)!;
          cur.draughtM = pf.draughtM ?? cur.draughtM;
          cur.destinationText = pf.destinationText ?? cur.destinationText;
        }
        else { byImo.set(pf.imo, pf); fixes.push(pf); }
      }
    }
  } catch (e) {
    if (e instanceof AisNotConfigured) {
      stats.not_configured = true;
      return stats;
    }
    throw e;
  }
  stats.fixes = fixes.length;
  // X55.10: fix↔port identity is the gazetteer's — warmed once per batch (the
  // claimed-port distance's coordinates and the port-call attribution index
  // both read it). A failed warm is named ONCE and the call inference sits
  // the batch out (claimed-port distances degrade to unverifiable per fix,
  // never "contradicts").
  let portIdxOk = true;
  if (fixes.length) {
    try {
      await warmPortCallIndex(db);
    } catch (e) {
      portIdxOk = false;
      stats.errors.push(`gazetteer warm failed (${(e as Error).message.slice(0, 120)}) — no port-call inference this batch; gazetteer-only claimed ports get no distance (unverifiable, named per fix) (X55.10)`);
    }
  }
  // golden-QA loop-3 residual #1 (live: "668 still unasked" flat across 5
  // slices): name the pro-tier answers that landed WITHOUT the pro-carried
  // fields. Their stored fix keeps lacking draught/destination, so the next
  // slice's cohort selection would re-ask the SAME hulls forever — the
  // lane's answered_empty exclusion reads this list. Pro batches only: the
  // cron's claim-derived path never carries it (200-hull lists in every
  // audit entry are noise, and basic tier never carries draught at all).
  if (opts.pro) {
    // golden-QA loop 3 final: WHO answered rides with the empty-answer list —
    // the relight cohort's vendor-dark misses are asked-minus-answered
    stats.answered_imos = fixes.map((f) => f.imo);
    const empty = fixes
      .filter((f) => f.draughtM == null && (f.destinationText == null || f.destinationText.trim() === ""))
      .map((f) => f.imo);
    if (empty.length) stats.answered_empty_imos = empty;
  }

  const now = Date.now();
  for (const fix of fixes) {
    // draught_m / destination_text are CONDITIONALLY present: on upsert,
    // PostgREST only updates columns in the payload — an absent key keeps the
    // stored pro-tier value, a null would erase it.
    const { error } = await db.from("vessel_positions").upsert({
      imo: fix.imo,
      // 0074: BOTH shapes — the 0001 columns (ts/geo) and the code's (0074
      // reconciled the drift that kept this table at 0 rows)
      ts: fix.observedAt,
      geo: `(${fix.lon},${fix.lat})`,
      lat: fix.lat,
      lon: fix.lon,
      speed_kn: fix.speedKn ?? null,
      course_deg: fix.courseDeg ?? null,
      status: fix.status ?? null,
      ...(fix.draughtM != null ? { draught_m: fix.draughtM } : {}),
      ...(fix.destinationText != null ? { destination_text: fix.destinationText } : {}),
      observed_at: fix.observedAt,
      source: fix.source,
    }, { onConflict: "imo,ts" });
    if (error) {
      stats.errors.push(`position ${fix.imo}: ${error.message}`);
      continue;
    }

    const claim = latestClaim.get(fix.imo);
    let distance: number | null = null;
    let note: string | undefined;
    if (claim?.port) {
      try {
        distance = Math.round(distanceFixToPort(fix, claim.port) * 10) / 10;
      } catch (e) {
        note = (e as Error).message;
      }
    }
    const ageDays = claim ? (now - Date.parse(claim.at)) / 86400_000 : 999;
    // No resolvable distance → UNVERIFIABLE ("stale"), never "contradicts":
    // an unreadable position is not a lie, and a false contradicts fires a
    // false deviation event on every cron tick downstream (bug-bounty HIGH).
    const verdict = distance != null ? verdictFor(distance, ageDays) : "stale";
    stats[verdict === "consistent" ? "consistent" : verdict === "stale" ? "stale" : "contradicts"]++;
    const { error: chkErr } = await db.from("position_checks").insert({
      imo: fix.imo,
      claimed_port: claim?.port ?? null,
      claimed_at: claim?.at ?? null,
      distance_nm: distance,
      verdict,
    });
    if (chkErr) stats.errors.push(`check ${fix.imo}: ${chkErr.message}`);
    else stats.checks++;

    // X14.2 ballast inference: draught vs the voyage's own declared state. A
    // voyage in `laden`/`discharging` (a "loaded, en route" claim, the
    // voyage's own words) meeting a ballast draught is a contradiction worth
    // surfacing; `ballast` + laden draught is NOT flagged (part-laden and
    // sticky crew values make the reverse too soft to accuse with).
    if (fix.draughtM != null) {
      stats.ballast_assessments++;
      const assessment = assessBallast({
        draughtM: fix.draughtM,
        summerDraftM: summerDraftByImo.get(fix.imo) ?? null,
        draughtObservedAt: fix.observedAt,
        lastPortCallAt: lastCallAtByImo.get(fix.imo) ?? null,
        now: new Date(now),
      });
      const voyage = voyageByImo.get(fix.imo);
      if (assessment.state === "ballast" && voyage && (voyage.status === "laden" || voyage.status === "discharging")) {
        stats.ballast_contradictions++;
        const { error: bErr } = await db.from("position_checks").insert({
          imo: fix.imo,
          claimed_port: null, // not a port claim — a draught-vs-voyage-state contradiction
          claimed_at: null,
          distance_nm: null,
          verdict: "contradicts",
        });
        if (bErr) stats.errors.push(`ballast check ${fix.imo}: ${bErr.message}`);
      }
    }

    // F4 port-call inference: slow + near a port = calling at it.
    // Open calls close when the vessel moves on — history accumulates, the
    // exotic-destination answer becomes queryable over time.
    // X55.10: the attribution index is the gazetteer's — a failed warm skips
    // the inference for the batch (named above), never a cold throw per fix.
    const call = portIdxOk ? inferCall(fix) : null;
    if (call) {
      const { data: openCall } = await db
        .from("port_calls")
        .select("id, first_seen_at, fixes_count")
        .eq("imo", call.imo)
        .eq("port", call.port)
        .is("departed_at", null)
        .order("last_seen_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (openCall) {
        await db.from("port_calls").update({ last_seen_at: call.at, fixes_count: (openCall.fixes_count as number) + 1 }).eq("id", openCall.id);
      } else {
        await db.from("port_calls").insert({
          imo: call.imo, port: call.port, first_seen_at: call.at, last_seen_at: call.at,
          source: fix.source, inferred_note: "slow (<1 kn) within 15 nm of the port position — an inference, not a berth confirmation",
        });
        stats.port_calls++;
      }
    } else if (portIdxOk) {
      // close any open call this vessel has elsewhere
      const { data: openCalls } = await db.from("port_calls").select("id, port").eq("imo", fix.imo).is("departed_at", null);
      for (const oc of openCalls ?? []) {
        if (shouldCloseCall(fix, oc.port as string)) {
          await db.from("port_calls").update({ departed_at: fix.observedAt }).eq("id", oc.id);
        }
      }
    }
  }

  await appendAuditLog(db, "worker:ais", { provider: provider.source, stats });
  return stats;
}
