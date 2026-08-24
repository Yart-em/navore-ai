import type { SupabaseClient } from "@supabase/supabase-js";
import { vesselKey } from "@/lib/market/identity";
import { normalizeName } from "@/lib/pipeline/normalize-name";
import { resolvePositionText } from "@/lib/engine/matching/ranges";
import { matchPortCode, toCandidate } from "@/lib/engine/matching/candidates";
import { loadGazetteer, type GazetteerIndex } from "@/lib/engine/matching/gazetteer";
import { resolveDestinations } from "@/lib/pipeline/dest-resolve";
import type { OpenTonnageRow } from "@/lib/engine/matching/candidates";
import type { TonnageCandidate } from "@/lib/engine/matching/funnel";
import { inferOpeningStates } from "@/lib/engine/matching/ais-openings";
import { matchOpenMarker } from "@/lib/discovery/open-markers";
import { assessBallast } from "@/lib/ais/ballast";

/**
 * The market-wide matching pool (X2): own open tonnage ∪ released market
 * tonnage ∪ AIS-inferred openings, deduped by vessel identity, with the
 * registry enrichment and position grammar applied. Extracted from
 * app/api/matching/run/route.ts — the pool is a DECISION (three sources, one
 * identity rule, positions resolved), so it must exist exactly once: the
 * route and the X12 capability registry both call this, never a copy.
 *
 * The client is the caller's choice — service role (the route) or RLS-scoped
 * (the copilot): every table read here is either tenant-scoped (RLS does the
 * isolation), platform-shared read_all, or market-gated.
 */

export interface TonnagePool {
  pool: TonnageCandidate[];
  /** every imo seen across the three sources (for downstream enrichment) */
  allImos: number[];
  /** vessels registry rows keyed by imo (for downstream enrichment) */
  registry: Map<number, Record<string, unknown>>;
  /** per-source row counts (the route's audit line records them) */
  counts: { own: number; market: number; ais_inferred: number };
  /** X42.33(n): the gazetteer deep-resolve's failures, loud not thrown — the
   *  pool still builds from the artifact's answers */
  notes?: string[];
}

export async function buildTonnagePool(db: SupabaseClient, tenantId: string): Promise<TonnagePool> {
  // ---- pool sources (X2: market-wide) ----
  const { data: openRows, error: openErr } = await db
    .from("open_tonnage_current")
    .select("subject_key, imo, vessel_name, dwt, vessel_class, current_score, last_seen_at")
    .eq("tenant_id", tenantId)
    .order("current_score", { ascending: false })
    .limit(200);
  if (openErr) throw new Error(`open tonnage fetch: ${openErr.message}`);

  const { data: marketRows, error: mktErr } = await db
    .from("market_tonnage")
    .select("imo, vessel_name, dwt, vessel_class, open_port, open_date, corroboration_n")
    .eq("is_released", true)
    .order("released_at", { ascending: false }) // deterministic pool: freshest released position wins the dedupe
    .limit(500);
  if (mktErr) throw new Error(`market tonnage fetch: ${mktErr.message}`);

  const { data: portCalls, error: pcErr } = await db
    .from("port_calls")
    .select("imo, port, first_seen_at, last_seen_at, departed_at")
    .order("last_seen_at", { ascending: false })
    .limit(4000);
  if (pcErr) throw new Error(`port calls fetch: ${pcErr.message}`);

  // X14.3: draught/destination per imo from the position layer (for the
  // departed_ballast leg) + the last call per imo (for the sticky-draught flag)
  const { data: posRows, error: posErr } = await db
    .from("vessel_positions")
    .select("imo, draught_m, destination_text, observed_at")
    .order("observed_at", { ascending: false })
    .limit(2000);
  if (posErr) throw new Error(`vessel positions fetch: ${posErr.message}`);
  const latestFix = new Map<number, { draught_m: number | null; destination_text: string | null; observed_at: string }>();
  for (const p of posRows ?? []) {
    if (!latestFix.has(p.imo as number)) latestFix.set(p.imo as number, { draught_m: (p.draught_m as number | null) ?? null, destination_text: (p.destination_text as string | null) ?? null, observed_at: p.observed_at as string });
  }
  const lastCallAt = new Map<number, string>();
  for (const c of portCalls ?? []) {
    if (!lastCallAt.has(c.imo as number)) lastCallAt.set(c.imo as number, c.last_seen_at as string);
  }

  // ---- reference plane for every pool imo (registry enrichment) ----
  const ownImos = (openRows ?? []).map((r) => r.imo).filter((x): x is number => x != null);
  const marketImos = (marketRows ?? []).map((r) => r.imo).filter((x): x is number => x != null);
  const aisImos = (portCalls ?? []).map((r) => r.imo).filter((x): x is number => x != null);
  const allImos = [...new Set([...ownImos, ...marketImos, ...aisImos])];
  const registry = new Map<number, Record<string, unknown>>();
  if (allImos.length) {
    const { data: vessels, error: vErr } = await db
      .from("vessels")
      .select("imo, name, built_year, dwt, geared, grain_fitted, vessel_class, sanctions_status, sanctions_checked_at, summer_draft_m")
      .in("imo", allImos);
    if (vErr) throw new Error(`vessels enrich: ${vErr.message}`); // silent degradation is not an option
    for (const v of vessels ?? []) registry.set(v.imo as number, v);
  }

  // latest open_tonnage evidence payload per imo (own rows: position text + open date)
  const latestPayload = new Map<number, { load_port?: string | null; subject?: string | null; laycan_from?: string | null }>();
  if (ownImos.length) {
    const { data: ev, error: evErr2 } = await db
      .from("evidence")
      .select("imo, payload, observed_at")
      .eq("tenant_id", tenantId)
      .eq("fact_type", "open_tonnage")
      .eq("quarantined", false)
      .in("imo", ownImos)
      .order("observed_at", { ascending: false })
      .limit(500);
    if (evErr2) throw new Error(`evidence payload fetch: ${evErr2.message}`);
    for (const row of ev ?? []) {
      if (row.imo != null && !latestPayload.has(row.imo)) {
        latestPayload.set(row.imo, (row.payload ?? {}) as { load_port?: string | null; subject?: string | null; laycan_from?: string | null });
      }
    }
  }

  /*
   * X42.11(c) — IMO-completeness on the own rows. A name-keyed facet (imo
   * NULL) carries its name in subject_key ("name:<normalized>"); the
   * vessels join leaves vessel_name NULL and the imo-keyed payload recovery
   * cannot reach it — that is how contactable inbox tonnage entered the
   * pool as anonymous "unknown" rows while vendor AIS hulls (no contacts)
   * filled the shortlists. Recover the name, recover the latest payload BY
   * NAME, and mark the resolution state from the X35 lane's queue:
   * "pending_alias" (named, resolution in flight) or "unresolved" (a
   * defect, not a row).
   */
  const nameOf = (sk: string) => sk.slice("name:".length);
  const nameKeyedKeys = [...new Set(
    (openRows ?? [])
      .map((r) => r.subject_key as string | null)
      .filter((k): k is string => typeof k === "string" && k.startsWith("name:"))
      .map((k) => nameOf(k)),
  )];
  const latestPayloadByName = new Map<string, Record<string, unknown>>();
  const pendingAliases = new Set<string>();
  const statedDwtByName = new Map<string, number>();
  if (nameKeyedKeys.length) {
    const { data: evN, error: evNErr } = await db
      .from("evidence")
      .select("payload, observed_at")
      .eq("tenant_id", tenantId)
      .eq("fact_type", "open_tonnage")
      .eq("quarantined", false)
      .is("imo", null)
      .order("observed_at", { ascending: false })
      .limit(500);
    if (evNErr) throw new Error(`evidence payload-by-name fetch: ${evNErr.message}`);
    for (const row of evN ?? []) {
      const p = (row.payload ?? {}) as { subject?: unknown };
      const key = typeof p.subject === "string" ? normalizeName(p.subject) : null;
      if (key && !latestPayloadByName.has(key)) latestPayloadByName.set(key, row.payload as Record<string, unknown>);
    }
    const { data: al, error: alErr } = await db
      .from("vessel_aliases")
      .select("alias, stated_dwt")
      .is("imo", null)
      .in("alias", nameKeyedKeys);
    if (alErr) throw new Error(`pending alias fetch: ${alErr.message}`);
    for (const a of al ?? []) {
      pendingAliases.add(a.alias as string);
      // X42.19(b): the dwt the desk was TOLD (0087) — the pool's first dwt
      // source for a name-keyed hull, so the class-typical assumption fires
      // for fewer hulls
      if ((a.stated_dwt as number | null) != null) statedDwtByName.set(a.alias as string, a.stated_dwt as number);
    }
  }

  // X42.19(b): imo-linked hulls whose REGISTRY row lacks dwt fall back to the
  // alias lane's stated dwt too (vessel-find reads it first for the same
  // reason, lib/pipeline/vessel-find.ts)
  const statedDwtByImo = new Map<number, number>();
  const dwtLessImos = allImos.filter((i) => registry.get(i)?.dwt == null);
  if (dwtLessImos.length) {
    const { data: alI, error: alIErr } = await db
      .from("vessel_aliases")
      .select("imo, stated_dwt")
      .in("imo", dwtLessImos)
      .not("stated_dwt", "is", null);
    if (alIErr) throw new Error(`stated-dwt alias fetch: ${alIErr.message}`);
    for (const a of alI ?? []) {
      if (!statedDwtByImo.has(a.imo as number)) statedDwtByImo.set(a.imo as number, a.stated_dwt as number);
    }
  }

  // ---- assemble the pool: own > market > ais_inferred, deduped by VESSEL
  // IDENTITY (imo when linked, else name+dwt-band — a name-only vessel must
  // not enter twice through two identity shapes)
  const seenKeys = new Set<string>();
  const seen = (c: { imo?: number; name: string; dwt: number | null }): boolean => {
    const k = vesselKey({ imo: c.imo ?? null, name: c.name, dwt: c.dwt });
    if (!k) return false; // no identity → cannot dedupe, keep (loud downstream)
    if (seenKeys.has(k)) return true;
    seenKeys.add(k);
    return false;
  };
  const pool: TonnageCandidate[] = [];
  // X55.10: the gazetteer decides range membership (X47.E2) — warmed once per
  // pool build, threaded into every resolvePositionText/toCandidate below. An
  // unreadable gazetteer degrades to "range unverifiable" per row (kept and
  // flagged, never artifact-decided), and the note names it.
  let gaz: GazetteerIndex | null = null;
  const deepNotes: string[] = [];
  try {
    gaz = await loadGazetteer(db);
  } catch (e) {
    deepNotes.push(`the gazetteer read failed (${(e as Error).message.slice(0, 120)}) — range positions stay unverifiable this run, named not artifact-decided (X55.10)`);
  }
  for (const r of openRows ?? []) {
    const sk = typeof r.subject_key === "string" && r.subject_key.startsWith("name:") ? r.subject_key : null;
    const nameKey = r.imo == null && sk ? nameOf(sk) : null;
    // X42.11(c): name-keyed rows recover their name from subject_key and
    // their latest payload BY NAME (the imo-keyed recovery cannot reach them)
    const latest = r.imo != null
      ? (latestPayload.get(r.imo) ?? null)
      : nameKey
        ? ((latestPayloadByName.get(nameKey) ?? null) as { load_port?: string | null; subject?: string | null; laycan_from?: string | null } | null)
        : null;
    const row = nameKey && r.vessel_name == null ? { ...r, vessel_name: nameKey } : r;
    const c = toCandidate(row as OpenTonnageRow, latest, registry.get(r.imo as number) ?? null, gaz);
    // X42.19(b): the alias lane's desk-stated dwt fills an unverified hull
    // BEFORE the class-typical assumption would (vessel-find's read order)
    if (c.dwt == null) {
      const stated = (r.imo != null ? statedDwtByImo.get(r.imo as number) : undefined) ?? (nameKey ? statedDwtByName.get(nameKey) : undefined);
      if (stated != null) c.dwt = stated;
    }
    c.pool_source = "own";
    // X42.11(c): a candidate surfaces with IMO or an explicit resolution
    // state — "unknown" is a defect, not a row
    c.resolution = c.imo != null ? "imo" : nameKey && pendingAliases.has(nameKey) ? "pending_alias" : "unresolved";
    if (seen(c)) continue;
    pool.push(c);
  }
  // X42.33(n): the gazetteer deep-resolves what the artifact's 178 names
  // miss — pre-resolve the market rows' free-text positions the sync matcher
  // refuses, once per distinct text
  const deepPositions = new Map<string, { code: string; lat: number | null; lon: number | null }>();
  // X44.13(c): CONCURRENT over the distinct set — this loop awaited each
  // resolvePlace serially, and ~500 unresolvable market texts at a few
  // hundred ms each is ~2.5 minutes inside the price phase's 300 s (the
  // 12:59 price died with 155 s unaccounted exactly here). Same cure as the
  // dest-capture fix: distinct texts, bounded concurrency, memoized result.
  //
  // X46.3: the waterfall now runs COMPLETE here — artifact/range above, then
  // open-marker + gazetteer inside resolveDestinations, and ONLY the residue
  // spends a model call: batched, schema-forced, gazetteer-verified, banked
  // in the permanent dest_resolutions cache so the next pool build (any
  // tenant, any lane) reads the verdict for free.
  {
    const deepTexts = [...new Set(
      (marketRows ?? [])
        .map((r) => (typeof r.open_port === "string" ? r.open_port.trim() : ""))
        .filter((t) => t && !resolvePositionText(t, matchPortCode, gaz)), // the gazetteer grammar knows the rest
    )];
    const res = await resolveDestinations(db, deepTexts, { tenantId });
    deepNotes.push(res.summary, ...res.notes.slice(0, 5));
    for (const t of deepTexts) {
      const r = res.byText.get(t);
      if (!r) continue;
      if (r.code) deepPositions.set(t.toLowerCase(), { code: r.code, lat: r.lat, lon: r.lon });
      else deepNotes.push(r.note);
    }
  }

  for (const r of marketRows ?? []) {
    const reg = r.imo != null ? registry.get(r.imo) : null;
    // X2/X2.6: the market plane carries FREE TEXT positions ("SANTOS",
    // "ECSA") — resolve them like the own path does, or the whole market
    // pool lands at score 0 "unverifiable" (bug-bounty HIGH).
    let position = resolvePositionText(r.open_port as string | null, matchPortCode, gaz);
    // X55.10: the range rung's anti-shrink note rides the pool's audit notes
    if (position?.kind === "range" && position.note) deepNotes.push(position.note);
    // X42.33(n): the gazetteer fallback from the pre-resolve pass
    let deepCoords: { lat: number; lon: number } | null = null;
    if (!position && typeof r.open_port === "string") {
      const deep = deepPositions.get(r.open_port.trim().toLowerCase());
      if (deep) {
        position = { kind: "port", code: deep.code };
        if (deep.lat != null && deep.lon != null) deepCoords = { lat: deep.lat, lon: deep.lon };
      }
    }
    const candidate: TonnageCandidate = {
      imo: r.imo ?? undefined,
      name: r.vessel_name ?? "unknown",
      // X42.19(b): registry dwt, else the desk-stated alias dwt — never the
      // silent class-typical assumption at the top of a banded list
      dwt: (r.dwt ?? (r.imo != null ? statedDwtByImo.get(r.imo as number) : undefined)) ?? null,
      vessel_class: r.vessel_class ?? undefined,
      built_year: (reg?.built_year as number | undefined) ?? undefined,
      draft_m: ((reg?.summer_draft_m ?? reg?.draft_m) as number | undefined) ?? undefined,
      geared: (reg?.geared as boolean | undefined) ?? undefined,
      grain_fitted: (reg?.grain_fitted as boolean | undefined) ?? undefined,
      open_port: position?.kind === "port" ? position.code : undefined,
      open_ports: position?.kind === "range" ? position.codes : undefined,
      ...(position?.kind === "range" ? { open_member_coords: position.memberCoords } : {}), // X55.10: gazetteer member coords for the snap
      open_position_kind: position?.kind,
      ...(deepCoords ? { open_coords: deepCoords } : {}), // X42.33(n): the funnel snaps to these
      open_date: r.open_date ?? undefined,
      open_date_source: r.open_date ? "sourced" : "assumed",
      // the market plane carries corroboration, not a ledger confidence —
      // neutral 0.5 and the tiebreaker says so (assumed, never fabricated)
      confidence: 0.5,
      pool_source: "market",
    };
    if (seen(candidate)) continue;
    pool.push(candidate);
  }
  for (const o of inferOpeningStates(portCalls ?? [], {
    // X13.3: a coaster's voyage is days, not weeks — small tonnage reads
    // "open" at the shorter dwell threshold (dwt-keyed, never class-guessed)
    smallTonnageByImo: (imo) => {
      const d = registry.get(imo)?.dwt as number | null | undefined;
      return d != null && d <= 30_000;
    },
    // X14.3: the departed_ballast leg needs draught evidence and a readable
    // destination — latest fix per imo from vessel_positions
    ballastByImo: (imo) => {
      const fix = latestFix.get(imo);
      if (!fix?.draught_m) return null;
      return assessBallast({
        draughtM: fix.draught_m,
        summerDraftM: (registry.get(imo)?.summer_draft_m as number | null | undefined) ?? null,
        draughtObservedAt: fix.observed_at,
        lastPortCallAt: lastCallAt.get(imo) ?? null,
        now: new Date(),
      });
    },
    destinationByImo: (imo) => {
      const t = latestFix.get(imo)?.destination_text;
      // X14.2b: an open marker is not a port — "TO ORDER" as open_port was
      // the phantom-position defect. The dictionary decides, not a regex.
      if (!t || !t.trim() || matchOpenMarker(t)) return null;
      return matchPortCode(t) ?? t.trim().toUpperCase();
    },
    openMarkerByImo: (imo) => matchOpenMarker(latestFix.get(imo)?.destination_text),
  })) {
    // the matching pool takes ships usable NOW: open, or departed in ballast
    // (ETA computable). "discharging" is the prospective lane — tonnage_search
    // shows it, the funnel never matches a not-yet-open ship as if open.
    if (o.state === "discharging") continue;
    // X14.2b: an open_signal with no readable port has no position to score —
    // tonnage_search carries her; the funnel does not rank blind
    if (o.open_port == null) continue;
    const reg = registry.get(o.imo);
    const candidate: TonnageCandidate = {
      imo: o.imo,
      name: (reg?.name as string | undefined) ?? `imo ${o.imo}`,
      dwt: ((reg?.dwt as number | undefined) ?? statedDwtByImo.get(o.imo)) ?? null,
      vessel_class: (reg?.vessel_class as string | undefined) ?? undefined,
      built_year: (reg?.built_year as number | undefined) ?? undefined,
      draft_m: ((reg?.summer_draft_m ?? reg?.draft_m) as number | undefined) ?? undefined,
      geared: (reg?.geared as boolean | undefined) ?? undefined,
      grain_fitted: (reg?.grain_fitted as boolean | undefined) ?? undefined,
      open_port: o.open_port,
      open_position_kind: "port",
      open_date: o.open_date,
      open_date_source: "assumed", // inference, flagged end to end (X2.7)
      confidence: 0.3,             // the floor — a heard position always outranks an inference
      pool_source: "ais_inferred",
      evidence_refs: [o.basis],
    };
    if (seen(candidate)) continue;
    pool.push(candidate);
  }

  return {
    pool,
    allImos,
    registry,
    // post-dedupe, all three — one semantics, or the audit line mixes units
    counts: {
      own: pool.filter((c) => c.pool_source === "own").length,
      market: pool.filter((c) => c.pool_source === "market").length,
      ais_inferred: pool.filter((c) => c.pool_source === "ais_inferred").length,
    },
    ...(deepNotes.length ? { notes: deepNotes.slice(0, 20) } : {}),
  };
}
