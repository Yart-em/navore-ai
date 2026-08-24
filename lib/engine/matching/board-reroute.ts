/**
 * X49.4 — DAMAGE CONTROL, before new work (TIRYANDAFIL, 2026-08-13). The
 * boards persisted BEFORE X49.1's sea-routed gate (49274fb) ranked hulls on
 * great-circle ETAs: TIRYANDAFIL was cited to brokers off Chittagong as
 * fitting a Tuapse stem (GC 2,913 nm; by sea 5,286, ETA ~6 Sep vs a spot
 * cancelling), 87 of 189 "willing" hulls understated by >400 nm on the
 * audited board, 40 of them ALREADY WRITTEN TO, 29 optimistic by 7–12 days.
 *
 * This worker re-routes the persisted boards' candidates over the PERMANENT
 * sea_route_cache — vendorSeaRouteNm CACHE-ONLY: the worker may NOT spend
 * vendor money; a cache miss is reported `unverified`, never routed live —
 * re-times each candidate with the X49.1 gate arithmetic (seaGateVerdict —
 * reused, never reimplemented: free date + sea nm/speed + buffer +
 * chokepoint tolls), re-verdicts against the run's cancelling (stated, the
 * run-time laycan_synthesized stamp, or X49.3-synthesized anchored at the
 * RUN's clock — the window the desk saw, never today's), and emits the
 * retract-first list: candidates already CONTACTED (outreach_log
 * sent/approved) whose sea ETA cannot make the cancelling. The worker NEVER
 * sends anything — the desk retracts before a reply catches it out.
 *
 * The anchor: the persisted free_at is "ready at the LOAD port" — the
 * funnel's own chain was open-date + ballast leg + buffer, so the gate's
 * openFromMs (free AT THE ORIGIN) is backed out of the run's own numbers:
 * free_at − (stored ballast_nm/(speed×24) + the 1 d buffer). The ORIGIN is
 * the free position as the run saw it — the latest vessel_positions fix at
 * run time (fallback: the latest fix held, named as-of-now), resolved
 * through the X46.3 deterministic waterfall + the permanent dest_resolutions
 * cache (NEVER a model call), the gate-prefetch's own origin logic: laden
 * with a resolved voyage end → her discharge port; anything else → the fix.
 *
 * Dry-run writes NOTHING. An apply persists the recomputed verdict onto the
 * candidate's enrichment jsonb as a `sea_eta` sub-object with its basis —
 * the original GC numbers (eta_date, ballast_nm) are never overwritten; the
 * history stays.
 *
 * Engine code: deterministic, no model calls (the X43.6 tripwire).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { vendorSeaRouteNm } from "@/lib/ais/sea-route";
import { seaGateVerdict, isoDay, SEA_GATE_BUFFER_D, type SeaGateLeg, type SeaGateSource } from "./sea-gate";
import { synthesizeCancelling, basinKeyForPoint } from "./laycan-inference";
import { sizeClassFor } from "./x40-lane";
import { loadGazetteer, coordsForCode } from "./gazetteer";
import { WAYPOINT_PORTS } from "./x40-config";
import { resolveDestinationDeterministic, cachedDestResolution, normalizeDestText } from "@/lib/pipeline/dest-resolve";
import { pool } from "@/lib/concurrency";

const DAY_MS = 86_400_000;

/** The default recency window — a board older than its own discovery window
 *  (the circle read's 14 d, CIRCLE_READ_WINDOW_H) is stale history, not a
 *  live damage surface. `since`/`run_id` override. */
export const REROUTE_DEFAULT_WINDOW_D = 14;
/** The understated-margin defaults the audit named: >400 nm / >2 d. */
export const REROUTE_MARGIN_NM = 400;
export const REROUTE_MARGIN_D = 2;
/** The lane's own service speed (env.service_speed_kn is unset in
 *  production — the gate timed at 12 kn; the re-route keeps parity). */
export const REROUTE_SPEED_KN = 12;

export interface BoardRerouteOpts {
  /** DEFAULT TRUE at the route — an apply is an explicit dry_run:false */
  dryRun: boolean;
  /** ISO — the recency window's start (default now − 14 d) */
  since?: string | null;
  /** one board only */
  runId?: string | null;
  marginNm?: number;
  marginDays?: number;
  speedKn?: number;
  /** test seam — the window's anchor */
  now?: Date;
}

export type RerouteVerdict = "makes" | "misses" | "inert" | "unverified";

/** The sea_eta sub-object an apply stamps on enrichment — with its basis,
 *  never overwriting the original GC numbers. */
export interface SeaEtaStamp {
  eta_iso: string | null; // cache-sourced only (X49.1) — null on a miss/assumed
  source: SeaGateSource;
  sea_nm: number | null;
  toll_days: number;
  speed_kn: number;
  verdict: RerouteVerdict;
  cancelling: string | null;
  cancelling_source: "stated" | "synthesized" | null;
  /** how much the stored GC-flavored numbers understated her — null when
   *  nothing comparable was stored */
  understated: { nm: number | null; days: number | null } | null;
  origin: string;
  basis: string; // the gate's own basis line, verbatim
  worker: "board-reroute";
  sow: "X49.4";
  recomputed_at: string;
}

export interface RetractEntry {
  run_id: string;
  cargo_order_id: string;
  imo: number | null;
  name: string;
  company: string | null;
  contacts: string[];
  outreach_status: string;
  outreach_sent_at: string | null;
  stored_eta: string | null;
  sea_eta_iso: string | null;
  sea_eta_source: SeaGateSource;
  cancelling: string;
  cancelling_source: "stated" | "synthesized";
  understated_nm: number | null;
  understated_days: number | null;
  basis: string;
}

export interface BoardRerouteBoard {
  run_id: string;
  cargo_order_id: string;
  load_port: string;
  created_at: string;
  cancelling: string | null;
  cancelling_source: "stated" | "synthesized" | null;
  candidates: number;
  cache_hits: number;
  unverified: number;
  optimistic: number;
  optimistic_names: string[]; // bounded at 40 — the naming bound, never the whole pile
  contacted_infeasible: number;
}

export interface BoardRerouteStats {
  dry_run: boolean;
  since: string;
  margin_nm: number;
  margin_days: number;
  speed_kn: number;
  boards_scanned: number;
  /** runs skipped — the order is closed or the run carries none (not an OPEN board) */
  boards_skipped_not_open: number;
  /** no cancelling stated or synthesizable — the gate could not cancel (X49.3's inert, counted) */
  boards_inert: number;
  candidates_rechecked: number;
  cache_hits: number;
  /** cache miss — reported, NEVER routed live (cacheOnly: zero vendor spend) */
  cache_misses_unverified: number;
  /** of the misses: coords were held, so the corridor-factor estimate rides
   *  the stamp for INFORMATION (assumed, named) — never a verdict */
  corridor_assumed: number;
  /** no stored free_at/ballast to anchor the gate's openFromMs — named */
  no_anchor: number;
  /** no fix held at all — no origin to route from — named */
  no_position: number;
  /** stored ETA optimistic by more than the margin */
  optimistic: number;
  /** candidates with sent/approved outreach on this stem */
  contacted: number;
  /** contacted AND the sea ETA misses the cancelling — the retract-first list */
  contacted_infeasible: number;
  /** enrichment.sea_eta stamps written (0 on a dry run) */
  applied: number;
  boards: BoardRerouteBoard[]; // bounded at 50
  retract: RetractEntry[];
  errors: string[];
}

interface RunRow {
  id: string;
  cargo_order_id: string | null;
  requirement: Record<string, unknown> | null;
  stages: Record<string, unknown> | null;
  created_at: string;
}

interface CandRow {
  id: string;
  imo: number | null;
  name: string;
  eta_date: string | null;
  ballast_nm: number | null;
  enrichment: Record<string, unknown> | null;
}

export async function rerouteBoards(
  db: SupabaseClient,
  tenantId: string,
  opts: BoardRerouteOpts,
): Promise<BoardRerouteStats> {
  const now = opts.now ?? new Date();
  const since = opts.since ?? new Date(now.getTime() - REROUTE_DEFAULT_WINDOW_D * DAY_MS).toISOString();
  const marginNm = opts.marginNm ?? REROUTE_MARGIN_NM;
  const marginDays = opts.marginDays ?? REROUTE_MARGIN_D;
  const speedKn = opts.speedKn ?? REROUTE_SPEED_KN;
  const recomputedAt = now.toISOString();

  const stats: BoardRerouteStats = {
    dry_run: opts.dryRun,
    since, margin_nm: marginNm, margin_days: marginDays, speed_kn: speedKn,
    boards_scanned: 0, boards_skipped_not_open: 0, boards_inert: 0,
    candidates_rechecked: 0, cache_hits: 0, cache_misses_unverified: 0, corridor_assumed: 0,
    no_anchor: 0, no_position: 0, optimistic: 0, contacted: 0, contacted_infeasible: 0,
    applied: 0, boards: [], retract: [], errors: [],
  };

  // ---- the tenant's recent runs
  let rq = db.from("matching_runs")
    .select("id, cargo_order_id, requirement, stages, created_at")
    .eq("tenant_id", tenantId)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(200);
  if (opts.runId) rq = db.from("matching_runs")
    .select("id, cargo_order_id, requirement, stages, created_at")
    .eq("tenant_id", tenantId)
    .eq("id", opts.runId)
    .limit(1) as never;
  const { data: runRows, error: runErr } = await rq;
  if (runErr) throw new Error(`matching_runs read: ${runErr.message}`);
  const runs = (runRows ?? []) as unknown as RunRow[];

  // ---- OPEN boards only: the order still active
  const orderIds = [...new Set(runs.map((r) => r.cargo_order_id).filter((x): x is string => x != null))];
  const orderById = new Map<string, { status: string | null; laycan_to: string | null; terms: Record<string, unknown> | null; load_port: string | null; load_lat: number | null; load_lon: number | null }>();
  for (let i = 0; i < orderIds.length; i += 200) {
    const { data: ords, error: oErr } = await db.from("cargo_orders")
      .select("id, status, laycan_to, terms, load_port, load_lat, load_lon")
      .in("id", orderIds.slice(i, i + 200));
    if (oErr) throw new Error(`cargo_orders read: ${oErr.message}`);
    for (const o of ords ?? []) orderById.set(String((o as { id: unknown }).id), o as never);
  }

  // one retract line per hull per stem ACROSS runs — runs read newest-first,
  // so the freshest verdict is the one that stands
  const retractSeen = new Set<string>();
  for (const run of runs) {
    const order = run.cargo_order_id != null ? orderById.get(run.cargo_order_id) : undefined;
    if (order == null || (order.status ?? "active") !== "active") {
      stats.boards_skipped_not_open++;
      continue;
    }
    try {
      await rerouteOneBoard(db, tenantId, run, order, stats, { marginNm, marginDays, speedKn, recomputedAt, dryRun: opts.dryRun, retractSeen });
      stats.boards_scanned++;
    } catch (e) {
      if (stats.errors.length < 10) stats.errors.push(`run ${run.id}: ${(e as Error).message.slice(0, 160)}`);
    }
  }
  return stats;
}

async function rerouteOneBoard(
  db: SupabaseClient,
  tenantId: string,
  run: RunRow,
  order: { status: string | null; laycan_to: string | null; terms: Record<string, unknown> | null; load_port: string | null; load_lat: number | null; load_lon: number | null },
  stats: BoardRerouteStats,
  ctx: { marginNm: number; marginDays: number; speedKn: number; recomputedAt: string; dryRun: boolean; retractSeen: Set<string> },
): Promise<void> {
  const req = (run.requirement ?? {}) as Record<string, unknown>;
  const loadPort = String(req.load_port ?? order.load_port ?? "");
  const reqLoadCoords = (req.load_coords ?? null) as { lat: number; lon: number } | null;
  const polCoords = reqLoadCoords
    ?? (order.load_lat != null && order.load_lon != null ? { lat: order.load_lat, lon: order.load_lon } : null)
    // X55.10: the last-resort POL coordinates are the gazetteer's (canonical
    // identity; a read failure is named and the frozen alias baseline covers
    // artifact-era codes) — the routing artifact is never an identity source
    ?? (await (async () => {
      try {
        return coordsForCode(await loadGazetteer(db), loadPort);
      } catch (e) {
        stats.errors.push(`gazetteer read failed (${(e as Error).message.slice(0, 100)}) — the POL-coords fallback rides the frozen alias baseline (X55.10)`);
        return coordsForCode(null, loadPort);
      }
    })());
  // the cache ask's POL end — the gate's own preference: coordinates when
  // held, else the code the vendor places (keys match the prefetch's buys)
  const polEnd: { lat: number; lon: number } | { unlocode: string } = polCoords ?? { unlocode: loadPort };

  // ---- the cancelling the run's gate SHOULD have tested (X49.3): stated →
  // the run-time synthesized stamp → the registration inference → synthesized
  // NOW-ANCHORED-AT-THE-RUN (the window the desk saw, never today's date).
  let cancellingTo: string | null = null;
  let cancellingSource: "stated" | "synthesized" | null = null;
  const reqSynth = (req.laycan_synthesized ?? null) as { to?: string; from?: string; rule?: string } | null;
  const terms = (order.terms ?? {}) as Record<string, unknown>;
  const inferredStamp = (terms.laycan_inferred ?? null) as { to?: string; from?: string; rule?: string } | null;
  if (Number.isFinite(Date.parse(order.laycan_to ?? String(req.laycan_to ?? "")))) {
    cancellingTo = (order.laycan_to ?? String(req.laycan_to)) as string;
    cancellingSource = "stated";
  } else if (Number.isFinite(Date.parse(reqSynth?.to ?? ""))) {
    cancellingTo = reqSynth!.to!;
    cancellingSource = "synthesized";
  } else if (Number.isFinite(Date.parse(inferredStamp?.to ?? ""))) {
    cancellingTo = inferredStamp!.to!;
    cancellingSource = "synthesized";
  } else {
    const termsText = [terms.raw, terms.terms_text, terms.text, terms.cargo, terms.laycan_text_from, terms.laycan_text_to]
      .filter((x): x is string => typeof x === "string" && x.trim() !== "").join(" ");
    const band = ((run.stages ?? {}) as { band?: { min_dwt?: number; max_dwt?: number } }).band;
    const bandMid = band?.min_dwt != null && band?.max_dwt != null ? Math.round((band.min_dwt + band.max_dwt) / 2) : null;
    const synth = await synthesizeCancelling(db, {
      text: termsText,
      basin: polCoords ? basinKeyForPoint(polCoords.lat, polCoords.lon) : null,
      size_class: bandMid != null ? sizeClassFor(bandMid) : null,
      now: new Date(run.created_at), // the RUN's clock — damage is measured against the window the desk saw
    });
    if (synth) {
      cancellingTo = synth.to;
      cancellingSource = "synthesized";
    }
  }
  // the gate's own convention: a date-only cancelling is END-OF-DAY
  const cancellingMs = cancellingTo != null ? Date.parse(cancellingTo) : null;
  const cancellingEndMs = cancellingMs != null && Number.isFinite(cancellingMs)
    ? cancellingMs + (cancellingTo!.trim().length <= 10 ? DAY_MS : 0)
    : null;
  if (cancellingEndMs == null) stats.boards_inert++;

  const board: BoardRerouteBoard = {
    run_id: run.id, cargo_order_id: run.cargo_order_id!, load_port: loadPort, created_at: run.created_at,
    cancelling: cancellingTo, cancelling_source: cancellingSource,
    candidates: 0, cache_hits: 0, unverified: 0, optimistic: 0, optimistic_names: [], contacted_infeasible: 0,
  };

  // ---- the board's candidates
  const { data: candRows, error: cErr } = await db.from("matching_candidates")
    .select("id, imo, name, eta_date, ballast_nm, enrichment")
    .eq("run_id", run.id)
    .limit(1000);
  if (cErr) throw new Error(`matching_candidates read: ${cErr.message}`);
  const cands = (candRows ?? []) as unknown as CandRow[];
  board.candidates = cands.length;
  if (cands.length === 0) {
    if (stats.boards.length < 50) stats.boards.push(board);
    return;
  }

  // ---- the free position AS THE RUN SAW IT: the latest fix at run time
  // (fallback: the latest held, named as-of-now) — one read, picked in JS.
  const imos = [...new Set(cands.map((c) => c.imo).filter((i): i is number => i != null && i > 0))];
  const fixByImo = new Map<number, { lat: number; lon: number; destination_text: string | null; as_of_now: boolean }>();
  const runMs = Date.parse(run.created_at);
  for (let i = 0; i < imos.length; i += 200) {
    const { data: pos, error: pErr } = await db.from("vessel_positions")
      .select("imo, lat, lon, destination_text, observed_at")
      .in("imo", imos.slice(i, i + 200))
      .order("observed_at", { ascending: false })
      .limit(4000);
    if (pErr) throw new Error(`vessel_positions read: ${pErr.message}`);
    for (const p of pos ?? []) {
      const r = p as { imo: number; lat: number; lon: number; destination_text: string | null; observed_at: string };
      const cur = fixByImo.get(r.imo);
      const pMs = Date.parse(String(r.observed_at));
      const asOfRun = Number.isFinite(pMs) && pMs <= runMs;
      if (cur == null) {
        fixByImo.set(r.imo, { lat: r.lat, lon: r.lon, destination_text: r.destination_text, as_of_now: !asOfRun });
      } else if (cur.as_of_now && asOfRun) {
        // the first at-or-before-run row beats an as-of-now fallback (desc order)
        fixByImo.set(r.imo, { lat: r.lat, lon: r.lon, destination_text: r.destination_text, as_of_now: false });
      }
    }
  }

  // ---- resolve each distinct destination text ONCE — the deterministic
  // waterfall, then the permanent dest_resolutions cache; NEVER a model call
  const destTexts = [...new Set([...fixByImo.values()].map((f) => f.destination_text?.trim()).filter((t): t is string => !!t))];
  const resolvedByText = new Map<string, { code: string | null; lat: number | null; lon: number | null; purpose: string } | null>();
  await pool(destTexts, 12, async (t) => {
    try {
      let r = await resolveDestinationDeterministic(db, t);
      if (r.resolved_by === "unresolved") r = (await cachedDestResolution(db, t)) ?? r;
      resolvedByText.set(normalizeDestText(t), { code: r.code, lat: r.lat, lon: r.lon, purpose: r.purpose });
    } catch {
      resolvedByText.set(normalizeDestText(t), null); // one bad text never takes the board down
    }
  });

  // ---- the outreach cross-reference: contacted = sent/approved on THIS
  // stem (or stem-less — the desk wrote about the hull)
  const outreachByImo = new Map<number, { status: string; sent_at: string | null; counterparty_id: string | null }>();
  if (imos.length) {
    const { data: ol, error: olErr } = await db.from("outreach_log")
      .select("imo, counterparty_id, status, sent_at, cargo_order_id")
      .eq("tenant_id", tenantId)
      .in("imo", imos)
      .in("status", ["approved", "sent"])
      .limit(2000);
    if (olErr) throw new Error(`outreach_log read: ${olErr.message}`);
    for (const r of ol ?? []) {
      const row = r as { imo: number; counterparty_id: string | null; status: string; sent_at: string | null; cargo_order_id: string | null };
      if (row.cargo_order_id != null && row.cargo_order_id !== run.cargo_order_id) continue;
      const cur = outreachByImo.get(row.imo);
      // the LATEST contact rides the entry
      if (cur == null || String(row.sent_at ?? "") > String(cur.sent_at ?? "")) {
        outreachByImo.set(row.imo, { status: row.status, sent_at: row.sent_at, counterparty_id: row.counterparty_id });
      }
    }
  }
  const companyIds = [...new Set([...outreachByImo.values()].map((o) => o.counterparty_id).filter((x): x is string => x != null))];
  const companyById = new Map<string, string>();
  for (let i = 0; i < companyIds.length; i += 200) {
    const { data: comps } = await db.from("companies").select("id, name").in("id", companyIds.slice(i, i + 200));
    for (const c of comps ?? []) companyById.set(String((c as { id: unknown }).id), String((c as { name: unknown }).name ?? ""));
  }
  const contactIds = [...new Set(cands.flatMap((c) => {
    const lanes = ((c.enrichment ?? {}) as { lanes?: { contact_ids?: unknown } }).lanes;
    return Array.isArray(lanes?.contact_ids) ? (lanes!.contact_ids as unknown[]).filter((x): x is string => typeof x === "string") : [];
  }))];
  const contactById = new Map<string, string>();
  for (let i = 0; i < contactIds.length; i += 200) {
    const { data: cts } = await db.from("contacts").select("id, name").in("id", contactIds.slice(i, i + 200));
    for (const c of cts ?? []) contactById.set(String((c as { id: unknown }).id), String((c as { name: unknown }).name ?? ""));
  }

  // ---- re-route every candidate, cache-only
  const retractSeen = ctx.retractSeen;
  await pool(cands, 8, async (cand) => {
    const enr = (cand.enrichment ?? {}) as Record<string, unknown>;
    const freeAtMs = Date.parse(String(enr.free_at ?? ""));
    // the gate's openFromMs, backed out of the run's own numbers: free_at is
    // "ready at the LOAD port" = open-date + stored ballast leg + the buffer
    const anchorable = Number.isFinite(freeAtMs) && cand.ballast_nm != null;
    const openFromMs = anchorable ? freeAtMs - ((cand.ballast_nm! / (ctx.speedKn * 24)) + SEA_GATE_BUFFER_D) * DAY_MS : NaN;

    // the origin — the gate-prefetch's own free-position logic over the
    // run-time fix: laden with a resolved voyage end → her discharge port;
    // anything else (ballast/idle, waypoint, open marker, unresolved) → the fix
    let origin: { lat: number; lon: number } | { unlocode: string } | null = null;
    let originCoords: { lat: number; lon: number } | null = null;
    let originLabel = "her open position";
    const fix = cand.imo != null ? fixByImo.get(cand.imo) : undefined;
    if (fix != null) {
      const text = fix.destination_text?.trim();
      const r = text ? resolvedByText.get(normalizeDestText(text)) : null;
      if (text && r != null && r.code != null && r.purpose === "discharge_or_loading" && !WAYPOINT_PORTS.has(r.code.toLowerCase())) {
        origin = r.lat != null && r.lon != null ? { lat: r.lat, lon: r.lon } : { unlocode: r.code };
        originCoords = r.lat != null && r.lon != null ? { lat: r.lat, lon: r.lon } : null;
        originLabel = `her discharge ${r.code} ("${text}")${fix.as_of_now ? ", as-of-now fix" : ""}`;
      } else {
        origin = { lat: fix.lat, lon: fix.lon };
        originCoords = { lat: fix.lat, lon: fix.lon };
        originLabel = `her current fix${fix.as_of_now ? " (as-of-now — no run-time fix persisted)" : ""}`;
      }
    }

    let leg: SeaGateLeg | null = null;
    if (origin != null) {
      // CACHE-ONLY — the worker may NOT spend vendor money; a miss is
      // reported `unverified`, never routed live (X44.13b's purity holds here)
      const vr = await vendorSeaRouteNm(db, origin, polEnd, { cacheOnly: true });
      if (vr != null) leg = { nm: vr.distance_nm, basis: vr.basis, waypoints: vr.waypoints };
    }

    let stamp: SeaEtaStamp;
    if (!anchorable) {
      stats.no_anchor++;
      stamp = {
        eta_iso: null, source: "unverifiable", sea_nm: null, toll_days: 0, speed_kn: ctx.speedKn,
        verdict: "unverified", cancelling: cancellingTo, cancelling_source: cancellingSource,
        understated: null, origin: originLabel,
        basis: "no stored free_at/ballast_nm to anchor her free date at the origin — the run's own numbers cannot time her (named; never re-anchored on a guess)",
        worker: "board-reroute", sow: "X49.4", recomputed_at: ctx.recomputedAt,
      };
    } else if (origin == null) {
      stats.no_position++;
      stamp = {
        eta_iso: null, source: "unverifiable", sea_nm: null, toll_days: 0, speed_kn: ctx.speedKn,
        verdict: "unverified", cancelling: cancellingTo, cancelling_source: cancellingSource,
        understated: null, origin: "no position held",
        basis: "no vessel_positions fix is held for her — no origin to route from (named; never a bare great-circle presented as sea)",
        worker: "board-reroute", sow: "X49.4", recomputed_at: ctx.recomputedAt,
      };
    } else {
      const v = seaGateVerdict({
        openFromMs, origin: originCoords, originLabel,
        pol: polCoords, polLabel: loadPort,
        leg, speedKn: ctx.speedKn,
      });
      if (v.source === "sea_cache") { stats.cache_hits++; board.cache_hits++; }
      else {
        // a cache miss is reported UNVERIFIED, never routed live (cacheOnly
        // — zero vendor spend): the corridor estimate rides the stamp for
        // information (assumed, the basis says so) but no verdict, no
        // optimistic finding and no retraction ever stands on an assumed
        // number — a retract is the desk's expensive action and wants the
        // VERIFIED sea figure
        stats.cache_misses_unverified++;
        board.unverified++;
        if (v.source === "assumed_corridor") stats.corridor_assumed++;
      }
      // the understatement vs the stored GC-flavored numbers — counted only
      // on the VERIFIED sea number (the stamp carries the assumed-source
      // delta for information, never as a finding)
      const storedEtaMs = cand.eta_date != null ? Date.parse(cand.eta_date) : NaN;
      const deltaNm = v.seaNm != null && cand.ballast_nm != null ? v.seaNm - cand.ballast_nm : null;
      const deltaDays = v.etaMs != null && Number.isFinite(storedEtaMs) ? (v.etaMs - storedEtaMs) / DAY_MS : null;
      const understated = v.source === "sea_cache" &&
        ((deltaNm != null && deltaNm > ctx.marginNm) || (deltaDays != null && deltaDays > ctx.marginDays));
      if (understated) {
        stats.optimistic++;
        board.optimistic++;
        if (board.optimistic_names.length < 40) board.optimistic_names.push(cand.name);
      }
      const verdict: RerouteVerdict =
        cancellingEndMs == null ? "inert" // no cancelling stated or synthesizable — the gate could not cancel (X49.3, counted)
        : v.source !== "sea_cache" ? "unverified"
        : v.etaMs! > cancellingEndMs ? "misses" : "makes";
      stamp = {
        eta_iso: v.etaIso, source: v.source, sea_nm: v.seaNm, toll_days: v.tollDays, speed_kn: ctx.speedKn,
        verdict, cancelling: cancellingTo, cancelling_source: cancellingSource,
        understated: deltaNm != null || deltaDays != null
          ? { nm: deltaNm != null ? Math.round(deltaNm) : null, days: deltaDays != null ? Math.round(deltaDays * 10) / 10 : null }
          : null,
        origin: originLabel, basis: v.basis,
        worker: "board-reroute", sow: "X49.4", recomputed_at: ctx.recomputedAt,
      };

      // ---- the retract-first list: contacted AND cannot make the stem by sea
      const ol = cand.imo != null ? outreachByImo.get(cand.imo) : undefined;
      if (ol != null) stats.contacted++;
      if (ol != null && verdict === "misses") {
        const key = `${run.cargo_order_id}:${cand.imo ?? cand.name}`;
        if (!retractSeen.has(key)) {
          retractSeen.add(key);
          stats.contacted_infeasible++;
          board.contacted_infeasible++;
          const lanes = (enr as { lanes?: { contact_ids?: unknown } }).lanes;
          const cids = Array.isArray(lanes?.contact_ids) ? (lanes!.contact_ids as unknown[]).filter((x): x is string => typeof x === "string") : [];
          stats.retract.push({
            run_id: run.id, cargo_order_id: run.cargo_order_id!,
            imo: cand.imo, name: cand.name,
            company: ol.counterparty_id != null ? (companyById.get(ol.counterparty_id) ?? null) : null,
            contacts: cids.map((id) => contactById.get(id)).filter((x): x is string => x != null && x !== ""),
            outreach_status: ol.status, outreach_sent_at: ol.sent_at,
            stored_eta: cand.eta_date, sea_eta_iso: v.etaIso ?? (v.etaMs != null ? isoDay(v.etaMs) : null),
            sea_eta_source: v.source,
            cancelling: cancellingTo!, cancelling_source: cancellingSource!,
            understated_nm: stamp.understated?.nm ?? null,
            understated_days: stamp.understated?.days ?? null,
            basis: v.basis,
          });
        }
      }
    }

    stats.candidates_rechecked++;
    // APPLY: the recomputed verdict rides the enrichment jsonb as `sea_eta`
    // — the original GC numbers (eta_date, ballast_nm columns) are NEVER
    // touched; the history stays.
    if (!ctx.dryRun) {
      const { error: uErr } = await db.from("matching_candidates")
        .update({ enrichment: { ...enr, sea_eta: stamp } })
        .eq("id", cand.id);
      if (uErr) {
        if (stats.errors.length < 10) stats.errors.push(`candidate ${cand.id} sea_eta write: ${uErr.message.slice(0, 120)}`);
      } else {
        stats.applied++;
      }
    }
  });

  if (stats.boards.length < 50) stats.boards.push(board);
}
