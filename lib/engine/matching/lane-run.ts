/**
 * X43.1 — ONE MATCHING FLOW. The X40 lane, factored out of the Next route so
 * it is callable IN-PROCESS as an engine capability.
 *
 * The audit finding this repeals (X43.0.3): the copilot's `run_matching`
 * called the bare `runMatchingFunnel` over `buildTonnagePool` — no
 * reachability circle, no sweep, no dest-capture, no trim/draft/blocked-port
 * or risk gates, no economics gate, no fixability ranking, and no
 * `matching_runs` row. The desk's chat answer was the weak old funnel while
 * the real lane ran only behind `POST /api/workers/tonnage-lane`. One flow,
 * one ledger, one precision dashboard: chat and the worker now execute the
 * SAME code path and write the same rows.
 *
 * Nothing in this module calls a model — it is engine code (X43.6), and the
 * lib/engine grep tripwire enforces that.
 */
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { routeBetween, type PortRef } from "@/lib/engine/routing";
import { loadGazetteer, gazetteerCached, coordsForCode } from "./gazetteer";
import { vendorSeaRouteNm, routeCacheKey } from "@/lib/ais/sea-route";
import { runCommissionedSweep, POSITION_SLA_MS } from "@/lib/ais/sweep";
import { readBasinBoard, boardCaptureRows, type BasinBoard } from "@/lib/ais/basin-board";

/** X44.5(a) — the inline discovery slice. Smaller than the worker's 200: this
 *  invocation must also resolve, enrich and price inside 300 s. At 6-pooled
 *  ~1 s calls this is ~20 s of wall clock buying the ~120 tiles nearest the
 *  load port — the zone that decides the laycan. */
const LANE_INLINE_TILES = 120;
import { resolveStowageFactor } from "@/lib/engine/matching/stem";
import { buildCargoSpec, classByName, classFor, classDwtWindow } from "@/lib/engine/matching/cargo-spec";
import { ensureStatics } from "@/lib/ais/statics";
import { commercialControlKeysForImo } from "@/lib/discovery/commercial-control";
import { fireWorker } from "@/lib/ops/dispatch";
import { keepsForDryCargo } from "@/lib/ais/vendor-filters";
import { plausibleDraftCeilingM } from "@/lib/engine/matching/cargo-spec";

/** X44.6 — the statics stage's wall-clock ceiling. The lane runs inside a 300 s
 *  platform invocation and everything after statics (positions, the funnel,
 *  pricing, the write) still has to fit; 90 s is the share that leaves the rest
 *  room. A run that finishes and names 400 unasked hulls is worth more than one
 *  that asks all of them and dies writing nothing. */
const STATICS_BUDGET_MS = 90_000;
/** X44.13(c)'s compose fold is DEAD (golden-QA loop 4): the per-slice window
 *  (LANE_INPUT_FOLD) IS the evidence-tail spend bound — a cut that
 *  re-promotes nothing is not a bound, it is a hole. */
/** golden-QA loop 2: the discovery window (14 d — anchored hulls go quiet;
 *  the free_at path and the X46.3 dest-resolution pass consume the SAME window) */
export const CIRCLE_READ_WINDOW_H = 336;

/** golden-QA R2 loop 3 / loop 2 / LOOP 4: THE LANE-INPUT WINDOW — the rows
 *  of positioned swept hulls ONE price slice composes (own-book/heard and
 *  unpositioned rows ride slice 0 on top of it). Born as the lane-input FOLD
 *  (a cut): the lane segment once measured 681 s on 1,637 rows and died at
 *  the 800 s FUNCTION_INVOCATION_TIMEOUT ceiling twice; 600 fit (run
 *  15cb7eaf, 1,152 inputs landed), 1,000 died (~1,550 inputs, 2026-08-13, no
 *  stage stamp) — 700 was the measured middle. Loop 4 (run cd6147f1) proved
 *  the fold's "they re-rank next run" claim FALSE across four runs —
 *  the same 31 golden hulls lost the nearest-N race every time as coverage
 *  densified. The fold is dead; 700 is now the per-slice WINDOW of the
 *  price-phase slicer (the enrich pattern ported to price): every window
 *  gets a slice, nothing is cut. */
export const LANE_INPUT_FOLD = 700;

/** X55.2: the on-demand identity fire's per-run cap — name-only board members
 *  asked per circle hit. The route's backoff dedup makes the re-ask free; the
 *  cap bounds ONE run's dispatch, and the pool's score order takes the most
 *  relevant names first. */
export const LANE_IDENTITY_ASK_CAP = 12;

/** The row shape the window partition needs — LaneFleetRow satisfies it
 *  structurally. */
export interface LaneSliceRow {
  imo?: number | null;
  name: string;
  position?: { lat?: number | null; lon?: number | null } | null;
  pool_source?: string | null;
}

/** golden-QA loop 4: THE PRICE-PHASE PARTITION, factored pure so the slicing
 *  is pinnable. The full post-S3 fleet is rebuilt identically every slice
 *  (the pre-lane stages are read-only and cache-served), then windowed:
 *  own-book/heard (`pool_source != null`) and unpositioned rows ride SLICE 0
 *  ALWAYS (heard tonnage never windows); positioned swept rows sort by a
 *  STABLE key — imo ascending, NOT distance: positions drift between slices
 *  and a distance order would re-shuffle the windows hop to hop — and window
 *  by `lane_slice × window`. Deterministic across rebuilds: the same fleet
 *  in yields the same windows out, even with position jitter. */
export function laneSliceWindows<T extends LaneSliceRow>(
  fleet: T[],
  window: number = LANE_INPUT_FOLD,
): { windows: T[][]; positioned: number; riders: number } {
  const riders = fleet.filter((f) => f.pool_source != null || f.position?.lat == null || f.position?.lon == null);
  const positioned = fleet.filter((f) => f.pool_source == null && f.position?.lat != null && f.position?.lon != null);
  const sorted = [...positioned].sort(
    (a, b) => (a.imo ?? Number.MAX_SAFE_INTEGER) - (b.imo ?? Number.MAX_SAFE_INTEGER) || a.name.localeCompare(b.name),
  );
  const totalSlices = Math.max(1, Math.ceil(sorted.length / window));
  const windows: T[][] = [];
  for (let s = 0; s < totalSlices; s++) {
    const sliceRows = sorted.slice(s * window, (s + 1) * window);
    windows.push(s === 0 ? [...riders, ...sliceRows] : sliceRows);
  }
  return { windows, positioned: sorted.length, riders: riders.length };
}

/** The slice note — the fold's remainder language ("re-rank next run") is
 *  dead: every window GETS a slice, so nothing is ever cut. */
export function laneSliceNote(opts: {
  lane_slice: number;
  total_slices: number;
  window: number;
  positioned: number;
  riders: number;
}): string {
  const from = opts.lane_slice * opts.window + 1;
  const to = Math.min((opts.lane_slice + 1) * opts.window, opts.positioned);
  return (
    `price slice ${opts.lane_slice} of ${opts.total_slices} (golden-QA loop 4): rows ${from.toLocaleString()}–${to.toLocaleString()} of ${opts.positioned.toLocaleString()} positioned swept hulls, windowed by imo (a stable key — positions drift between slices and a distance order would re-shuffle the windows)` +
    (opts.lane_slice === 0 ? ` + the ${opts.riders} own-book/heard/unpositioned row(s) — they ride slice 0 always` : "") +
    `; every window gets a slice, nothing is cut`
  );
}

/** One slice's summary, stored by index on the run row's stages.slicing —
 *  REPLACED by index, so a refired slice never double-counts. */
export interface LaneSliceSummary {
  candidates: number;
  unresolved: number;
  spec_in: number;
  spec_out: number;
  laycan_in: number;
  laycan_out: number;
}

/** The run-row stages read-modify-write, factored pure so the accumulation is
 *  pinnable. Every slice appends its `unresolved`/`unpriced` entries (deduped
 *  — a refire re-appends nothing), pushes its slice note onto the reslice log
 *  once, sets its per-slice summary BY INDEX, and bumps `slicing.completed`
 *  to the count of persisted slices. The FINAL slice additionally overwrites
 *  headlines/status/notes with the full picture — mid-chain the row says
 *  "composing", never a completeness claim (golden-QA loop 4). */
export function mergeSliceStages(
  prev: Record<string, unknown>,
  lane_slice: number,
  m: {
    unresolved: { name: string; reason: string; cause?: string }[];
    unpriced: { name: string; [k: string]: unknown }[];
    /** the funnel/gate drops — "every drop with stage + reason" must SURVIVE
     *  to the run row, or a hull dying at spec/laycan is invisible (33 golden
     *  hulls were nowhere-visible on run 6e33d321 until this rode).
     *  golden-QA loop 7: soft: true marks what WOULD have dropped on a stated
     *  cancelling but survived on a synthesized one — the truth, kept. */
    dropped: { name: string; stage: string; reason: string; soft?: boolean }[];
    reslice_note: string;
    summary: LaneSliceSummary;
    finalize: { headlines: string[]; status: string; note: string } | null;
  },
): Record<string, unknown> {
  const prevSlicing = (prev.slicing ?? {}) as Record<string, unknown>;
  const perSlice = Array.isArray(prevSlicing.per_slice) ? [...prevSlicing.per_slice] : [];
  perSlice[lane_slice] = m.summary;
  const completed = perSlice.filter((x) => x != null).length;
  const prevUnresolved = Array.isArray(prev.unresolved) ? (prev.unresolved as { name: string; reason: string; cause?: string }[]) : [];
  const seenU = new Set(prevUnresolved.map((u) => `${u.name}|${u.reason}|${u.cause ?? ""}`));
  const unresolved = [...prevUnresolved, ...m.unresolved.filter((u) => !seenU.has(`${u.name}|${u.reason}|${u.cause ?? ""}`))];
  const prevUnpriced = Array.isArray(prev.unpriced) ? (prev.unpriced as { name: string }[]) : [];
  const seenP = new Set(prevUnpriced.map((u) => u.name));
  const unpriced = [...prevUnpriced, ...m.unpriced.filter((u) => !seenP.has(u.name))];
  const prevDropped = Array.isArray(prev.dropped) ? (prev.dropped as { name: string; stage: string; reason: string; soft?: boolean }[]) : [];
  const seenD = new Set(prevDropped.map((d) => `${d.name}|${d.stage}|${d.reason}`));
  const dropped = [...prevDropped, ...m.dropped.filter((d) => !seenD.has(`${d.name}|${d.stage}|${d.reason}`))];
  const prevReslices = Array.isArray(prev.reslices) ? (prev.reslices as string[]) : [];
  const reslices = prevReslices.includes(m.reslice_note) ? prevReslices : [...prevReslices, m.reslice_note];
  return {
    ...prev,
    unresolved,
    unpriced,
    dropped,
    reslices,
    ...(m.finalize
      ? {
          headlines: m.finalize.headlines,
          status: m.finalize.status,
          notes: [...(Array.isArray(prev.notes) ? (prev.notes as string[]) : []), m.finalize.note],
        }
      : {}),
    slicing: { ...prevSlicing, completed, per_slice: perSlice },
  };
}

export interface LaneSlicePersistInput {
  tenant_id: string;
  cargo_order_id: string;
  /** 0-based slice index (the run's slice cursor) */
  lane_slice: number;
  total_slices: number;
  /** rows per window — LANE_INPUT_FOLD */
  window: number;
  /** whole-fleet counts — identical on every slice by construction */
  fleet_rows: number;
  positioned: number;
  riders: number;
  /** the run id threaded call-to-call — a slice past 0 always carries one;
   *  slice 0 with none MINTS a fresh run (a whole new run is the desk's
   *  intent then) */
  run_id: string | null;
  /** a FRESH run row's payload (slice 0 mints/rewrites with it) */
  mint: { requirement: Record<string, unknown>; stages: Record<string, unknown>; graph_version: string };
  /** this slice's append payload for the run row's stages */
  append: {
    unresolved: { name: string; reason: string; cause?: string }[];
    unpriced: { name: string; [k: string]: unknown }[];
    dropped: { name: string; stage: string; reason: string; soft?: boolean }[];
    reslice_note: string;
    summary: LaneSliceSummary;
  };
  /** set on the FINAL slice — the helper composes the completion line from
   *  the accumulated per-slice totals */
  finalize: boolean;
  /** the final slice's own lane headlines (order-level lines recompute
   *  identically every slice; the completion line carries the totals) */
  final_headlines: string[];
  /** candidate rows WITHOUT run_id — the helper injects the resolved run's id */
  candidates: Record<string, unknown>[];
  /** the window's fleet imos — the idempotency delete's scope (chunked) */
  window_imos: number[];
}

export interface LaneSlicePersistOutcome {
  run_id: string;
  action: "minted" | "rewrote" | "attached";
  /** true when the slice's summary was already on the run row — a refire is
   *  a no-op for the ledger (the caller still drives the next slice, X55.4) */
  already: boolean;
  completed: number;
  /** the composed completion line on the final slice, else null */
  completion_note: string | null;
}

/** golden-QA loop 4: THE SLICE'S PERSISTENCE. Slice 0 mints the run row
 *  FIRST (the candidates FK to it, 0014 schema) with the whole-fleet
 *  aggregates + `slicing: {window, total_slices, completed: 0}`; a slice 0
 *  carrying the run_id of an existing run for the order REWRITES the row
 *  (update, never a second insert) after deleting the whole run's
 *  candidates. Every slice deletes its window's candidates before inserting
 *  (a refired slice never double-inserts), then read-modify-writes the run
 *  row's stages (append unresolved/unpriced, the reslice log records the
 *  slice, per-slice summary by index, `slicing.completed` bumps). The final
 *  slice's merge carries the finalize overwrite — "all N slices composed". */
export async function persistLaneSlice(
  db: ReturnType<typeof supabaseAdmin>,
  input: LaneSlicePersistInput,
): Promise<LaneSlicePersistOutcome> {
  const slicingBase = {
    window: input.window,
    total_slices: input.total_slices,
    completed: 0,
    fleet_rows: input.fleet_rows,
    positioned: input.positioned,
    riders: input.riders,
    per_slice: [] as unknown[],
  };
  let runId = input.run_id;
  let prevStages: Record<string, unknown> | null = null;
  let action: LaneSlicePersistOutcome["action"];
  if (input.lane_slice === 0) {
    let rewrote = false;
    if (runId) {
      const { data: existing, error: rErr } = await db
        .from("matching_runs")
        .select("id")
        .eq("id", runId)
        .eq("tenant_id", input.tenant_id)
        .eq("cargo_order_id", input.cargo_order_id)
        .maybeSingle();
      if (rErr) throw new Error(`run read: ${rErr.message}`);
      if (existing?.id) {
        // the refire doctrine: the whole run's candidates go, the row is
        // REWRITTEN — never a second insert against the same run
        const { error: dErr } = await db.from("matching_candidates").delete().eq("run_id", runId);
        if (dErr) throw new Error(`slice 0 rewrite delete: ${dErr.message}`);
        prevStages = { ...input.mint.stages, slicing: slicingBase };
        const { error: uErr } = await db
          .from("matching_runs")
          .update({ requirement: input.mint.requirement, stages: prevStages })
          .eq("id", runId);
        if (uErr) throw new Error(`slice 0 rewrite: ${uErr.message}`);
        rewrote = true;
      } else {
        runId = null; // a carried id that matches nothing mints fresh
      }
    }
    if (!rewrote) {
      prevStages = { ...input.mint.stages, slicing: slicingBase };
      const { data: run, error: runErr } = await db
        .from("matching_runs")
        .insert({
          tenant_id: input.tenant_id,
          cargo_order_id: input.cargo_order_id,
          requirement: input.mint.requirement,
          stages: prevStages,
          graph_version: input.mint.graph_version,
        })
        .select("id")
        .single();
      if (runErr) throw new Error(`run insert: ${runErr.message}`);
      runId = run.id as string;
      action = "minted";
    } else {
      action = "rewrote";
    }
  } else {
    if (!runId) {
      throw new Error(`price slice ${input.lane_slice} carries no run_id — a slice past 0 always carries one (the lane adopts the in-progress run when the call lost it); refusing to orphan its candidates`);
    }
    const { data: existing, error: rErr } = await db.from("matching_runs").select("id, stages").eq("id", runId).maybeSingle();
    if (rErr) throw new Error(`run read: ${rErr.message}`);
    if (!existing) {
      throw new Error(`price slice ${input.lane_slice} carries run ${runId} but the row is gone — the run's root insert is missing (loud, never silent)`);
    }
    prevStages = ((existing as { stages?: Record<string, unknown> }).stages ?? {}) as Record<string, unknown>;
    action = "attached";
    const perSlice = (prevStages.slicing as { per_slice?: unknown[] } | undefined)?.per_slice;
    if (Array.isArray(perSlice) && perSlice[input.lane_slice] != null) {
      return {
        run_id: runId,
        action,
        already: true,
        completed: ((prevStages.slicing as { completed?: number }).completed ?? 0) as number,
        completion_note: null,
      };
    }
  }

  // every branch above either resolved a run row or threw — say so anyway
  if (runId == null || prevStages == null) {
    throw new Error("slice persist reached the ledger without a run row — unreachable by the branch contract, named anyway");
  }
  const runRowId = runId;
  const prev = prevStages;

  // THE IDEMPOTENCY DELETE — a refired slice's (partial) insert dies first,
  // then the window's candidates insert fresh (chunked: the IN list is
  // window-sized, and PostgREST caps a request line long before 700 values).
  // A rewrite already deleted the whole run's candidates above.
  if (action !== "rewrote") {
    for (let i = 0; i < input.window_imos.length; i += 200) {
      const { error: dErr } = await db
        .from("matching_candidates")
        .delete()
        .eq("run_id", runRowId)
        .in("imo", input.window_imos.slice(i, i + 200));
      if (dErr) throw new Error(`slice candidate idempotency delete: ${dErr.message}`);
    }
  }
  if (input.candidates.length) {
    const { error: candErr } = await db.from("matching_candidates").insert(
      input.candidates.map((c) => ({ ...c, run_id: runRowId })),
    );
    if (candErr) throw new Error(`candidates insert: ${candErr.message}`);
  }

  // the completion line is composed from the accumulated per-slice totals —
  // the FINAL slice's merge overwrites the mid-chain "composing" headline
  let finalize: { headlines: string[]; status: string; note: string } | null = null;
  if (input.finalize) {
    const prevPerSlice: (LaneSliceSummary | null)[] = Array.isArray((prev.slicing as { per_slice?: unknown[] } | undefined)?.per_slice)
      ? [...((prev.slicing as { per_slice: (LaneSliceSummary | null)[] }).per_slice)]
      : [];
    prevPerSlice[input.lane_slice] = input.append.summary;
    const totalCandidates = prevPerSlice.reduce((a: number, s) => a + (s?.candidates ?? 0), 0);
    const completion =
      `price slicing complete (golden-QA loop 4): all ${input.total_slices} slices composed — ${totalCandidates} candidate(s) persisted from ${input.fleet_rows.toLocaleString()} fleet rows ` +
      `(${input.positioned.toLocaleString()} positioned swept in ${input.total_slices} window(s) of ${input.window} + ${input.riders} own-book/heard/unpositioned row(s) on slice 0); every window got a slice, nothing was cut`;
    finalize = { headlines: [...input.final_headlines, completion], status: "complete", note: completion };
  }
  const merged = mergeSliceStages(prev, input.lane_slice, {
    unresolved: input.append.unresolved,
    unpriced: input.append.unpriced,
    dropped: input.append.dropped,
    reslice_note: input.append.reslice_note,
    summary: input.append.summary,
    finalize,
  });
  const { error: uErr } = await db.from("matching_runs").update({ stages: merged }).eq("id", runRowId);
  if (uErr) throw new Error(`run stages update: ${uErr.message}`);
  return {
    run_id: runRowId,
    action,
    already: false,
    completed: ((merged.slicing as { completed?: number }).completed ?? 0) as number,
    completion_note: finalize?.note ?? null,
  };
}

/* ───────────── golden-QA loop 2 (run 15cb7eaf): the enrich phase's cohort
   pro-poll — the biggest live golden lever ─────────────
   Run 15cb7eaf's unresolved ledger was ALL golden hulls and ALL starvation:
   discharge_timing_unverifiable ×8 ("employed passage … no vendor ETA and
   the fix is unroutable to the discharge port") and no_destination_not_idle
   ×5 ("NO draught reading, no status reported, and no destination
   broadcast"). Both classes die because the hull's stored AIS row lacks the
   pro-carried fields (draught / status / destination). Price never calls a
   vendor (X44.13b — untouched), so the enrich phase buys those fields for
   EXACTLY the cohort price will compose, through the ais worker's own batch
   path — never a second polling implementation. */

/** The pro-poll stage's wall-clock share of the enrich slice's 300 s. Today's
 *  enrich logged 895 statics 429s — the vendor's ceiling is CONCURRENCY, and
 *  the AIMD pool (vendorFetch) is the only safe throttle; 60 s buys a few
 *  32-imo slices a run and leaves statics (90 s) and the dest batch room. */
const PRO_POLL_BUDGET_MS = 60_000;
/** One runAisBatch per slice — the provider's own chunk size, so the vendor
 *  pool's AIMD sees the same shape the verifier already sends. */
const PRO_POLL_CHUNK = 32;

export interface ProPollCohortEntry {
  imo: number;
  name: string;
  /** great-circle nm from the load — the lane cohort's own ordering */
  nm: number;
  /** which pro-carried fields the latest stored fix lacks — the ask predicate */
  missing: ("draught" | "destination")[];
}

/** THE COHORT: the circle's band-surviving (in-band + EDGE), positioned,
 *  swept hulls — the SAME set the price phase composes across its slices
 *  (own-book/heard rows are heard already: skipped; unpositioned rows carry
 *  no fix to refine: skipped; unsized hulls are S3's vendor misses, named
 *  there). Prioritized missing-fields-first (the two unresolved classes are
 *  exactly these hulls), nearest-first inside each class, capped at the
 *  per-slice window. Pure, so the selection is pinnable without the vendor.
 *
 *  Honesty note: ETA rides no vessel_positions column today (the worker's
 *  write path persists draught/destination/status; eta_utc is consumed
 *  in-memory only), so every stored fix is eta-missing and draught/
 *  destination absence is the actionable discriminator. A fresh routable
 *  fix + resolved destination is what un-breaks the timing branch. */
export function selectProPollCohort(
  fixes: ReadonlyMap<number, { lat: number; lon: number; draught_m: number | null; destination_text: string | null }>,
  sized: ReadonlyMap<number, { name: string | null; dwt: number | null }>,
  opts: {
    center: { lat: number; lon: number };
    bandMinDwt: number;
    /** the EDGE admission ceiling (part_loader_max_dwt ?? max_dwt) — S3's own boundary */
    edgeCeilingDwt: number;
    /** own-book/heard imos — already heard, never polled */
    skipImos?: ReadonlySet<number>;
    fold?: number;
  },
): ProPollCohortEntry[] {
  const out: ProPollCohortEntry[] = [];
  for (const [imo, fix] of fixes) {
    if (opts.skipImos?.has(imo)) continue;
    const reg = sized.get(imo);
    const dwt = reg?.dwt ?? null;
    if (dwt == null || dwt < opts.bandMinDwt || dwt > opts.edgeCeilingDwt) continue;
    const missing: ProPollCohortEntry["missing"] = [];
    if (fix.draught_m == null) missing.push("draught");
    if (fix.destination_text == null || fix.destination_text.trim() === "") missing.push("destination");
    out.push({
      imo,
      name: reg?.name ?? `IMO ${imo}`,
      nm: greatCircleNm([opts.center.lat, opts.center.lon], [fix.lat, fix.lon]),
      missing,
    });
  }
  out.sort((a, b) =>
    (a.missing.length > 0) === (b.missing.length > 0)
      ? a.nm - b.nm
      : a.missing.length > 0 ? -1 : 1);
  return out.slice(0, opts.fold ?? LANE_INPUT_FOLD);
}

export interface ProPollStats {
  /** imos handed to the vendor this slice */
  asked: number;
  /** fixes written back through the worker's path (asked − answered = vendor misses, named in errors) */
  answered: number;
  /** asked AND answered, but the answer carried NO draught/destination —
   *  excluded from this run's remaining slices (loop-3 residual #1 / X49.4);
   *  counted so the stall is visible, never silent */
  answered_empty: number;
  /** 32-imo vendor chunks COMPLETED inside the budget — the loop's throughput made visible (golden-QA loop 3) */
  chunks: number;
  /** wall-clock the completed chunks consumed (ms) — the spend against the budget, named */
  spentMs: number;
  /** never asked — the budget ran out first; named, re-queued next slice (the X44.6 doctrine) */
  deferred: number;
  deferredNames: string[];
  errors: string[];
  not_configured: boolean;
}

/** golden-QA loop-3 residual #1 / X49.4 — the per-RUN answered-empty
 *  exclusion, factored pure so the stall fix is pinnable: a hull the
 *  pro-poll asked THIS run whose answer landed without draught/destination
 *  leaves the ask set for the run's remaining slices (re-asking her this
 *  run re-buys the SAME empty answer — the live stall: the same 32 hulls
 *  re-asked every slice, "668 still unasked" flat). Per-run ONLY — the set
 *  starts empty at phase "start"; the vendor's answer can change and a
 *  LATER run re-asks her. The excluded are returned for the count, never
 *  silently skipped. */
export function proPollAskSet(
  cohort: ProPollCohortEntry[],
  answeredEmpty: ReadonlySet<number>,
): { ask: ProPollCohortEntry[]; excluded: ProPollCohortEntry[] } {
  const ask: ProPollCohortEntry[] = [];
  const excluded: ProPollCohortEntry[] = [];
  for (const c of cohort) {
    if (c.missing.length === 0) continue; // field-complete hulls were never the ask set
    if (answeredEmpty.has(c.imo)) excluded.push(c);
    else ask.push(c);
  }
  return { ask, excluded };
}

/** The budget driver, statics-doctrine exact: spend from the FRONT of the
 *  prioritized list, stop STARTING work once the deadline passes, and count
 *  the unstarted as DEFERRED — named (bounded at 40), never silently
 *  stopped. `poll` is the seam: production wires runAisBatch (the ais
 *  worker's own pro path — same write path, same freshness stamps); tests
 *  wire a stub. A hull the poll answers WITH draught/destination carries
 *  them on her latest fix, so the next slice's cohort selection drops her
 *  from the ask set. A hull whose answer landed WITHOUT them (loop-3
 *  residual #1) stays "missing" on the stored fix forever — the caller's
 *  per-run answered_empty exclusion (proPollAskSet) is what drops her;
 *  she is COUNTED here (answered_empty), never silently re-asked.
 *
 *  golden-QA loop 3: the chunks LOOP until the 60 s budget is actually
 *  exhausted — run 4a4f32ac asked ONE chunk a slice ("32 asked, 968
 *  DEFERRED") because one contended chunk ate the budget; the loop stands
 *  (a chunk that can't start before the deadline never starts, in-flight
 *  finishes), and the per-chunk elapsed is now MEASURED and reported so the
 *  throughput is visible on the phase response instead of inferred from the
 *  deferral count. When the vendor answers fast a slice drains ~10× more;
 *  under 429 contention it degrades to one slow chunk, as today.
 *
 *  golden-QA loop 3 final: the DARK-HULL RELIGHT cohort rides this same
 *  driver (the `ask` shape widens to the imo/name minimum — the driver only
 *  ever read those two fields) on the SHARED window's remainder; its
 *  no-transmission misses return through the same `answered_empty` seam. */
export async function proPollBudgeted(
  ask: Pick<ProPollCohortEntry, "imo" | "name">[],
  opts: {
    budgetMs: number;
    chunk?: number;
    poll: (imos: number[]) => Promise<{ fixes: number; errors: string[]; not_configured?: boolean; answered_empty?: number[] }>;
  },
): Promise<ProPollStats> {
  const chunk = opts.chunk ?? PRO_POLL_CHUNK;
  const deadline = Date.now() + opts.budgetMs;
  const stats: ProPollStats = { asked: 0, answered: 0, answered_empty: 0, chunks: 0, spentMs: 0, deferred: 0, deferredNames: [], errors: [], not_configured: false };
  let done = 0; // cohort entries whose poll COMPLETED — the deferral cursor
  const t0 = Date.now();
  for (let i = 0; i < ask.length; i += chunk) {
    if (Date.now() >= deadline) break; // the next chunk can't fit — it never starts; in-flight work finishes, the unstarted re-queue
    const slice = ask.slice(i, i + chunk);
    const r = await opts.poll(slice.map((x) => x.imo));
    if (r.not_configured) {
      // the AIS layer is off — nothing was bought and nothing below counts as asked
      stats.not_configured = true;
      break;
    }
    stats.asked += slice.length;
    stats.answered += r.fixes;
    stats.answered_empty += r.answered_empty?.length ?? 0;
    stats.chunks++;
    stats.errors.push(...r.errors.slice(0, 10));
    done = i + slice.length;
  }
  stats.spentMs = Date.now() - t0;
  const rest = ask.slice(done);
  stats.deferred = rest.length;
  stats.deferredNames = rest.map((x) => x.name).slice(0, 40);
  return stats;
}

/* ───────────── golden-QA loop 3, FINAL (run b2a70106, order 2495ce57
   Novo→Bizerte, 2026-08-25): THE DARK-HULL RELIGHT — freshness recovery ───
   35 of 37 missing golden hulls were NOWHERE in the run — not in the fleet
   at all. Their newest vessel_positions fixes sat 20+ days old (the golden
   was ranked 2026-08-11/13 on then-fresh data; those hulls stopped
   broadcasting or were never re-polled), outside the circle read's 14-day
   window (CIRCLE_READ_WINDOW_H), and the blindness is CIRCULAR: a hull that
   is never a candidate is never re-polled by the ais verifier (it fires on
   the run's candidates), so a dark hull stayed dark FOREVER — RAZONI-class
   hulls the desk ranked sat invisible. The doctrine is the loop-2 window
   widening's own, applied to staleness: discovery is not judgment — a dark
   hull is not dropped, she is RE-ILLUMINATED. The cohort is registry-known
   ONLY (a hull is never invented): her last known fix in-capture regardless
   of age but older than the window, or the registry knows her and no
   position row exists at all. The poll rides the SAME pro-poll machinery
   (runAisBatch at pro tier — current position/draught/status/destination —
   and the answer writes vessel_positions fresh through the worker's own
   write path). And THE SLIDE RULE, named: a hull relit past the run stays
   OUT of THIS board — her fix lands fresh for the NEXT run's circle read; a
   fresh position is never faked into the current compose. */

/** A dark-hull cohort entry: the registry-known hull the relight asks the
 *  vendor to see again. */
export interface RelightCohortEntry {
  imo: number;
  name: string;
  /** great-circle nm from the load on the last known position — the cohort's
   *  own ordering; Infinity when she has no position row at all */
  nm: number;
  /** why she is dark: the newest stored fix is older than the circle window,
   *  or the registry knows her but no position row exists */
  dark: "stale_fix" | "no_position";
  /** hours since the newest stored fix — null when never positioned */
  fixAgeH: number | null;
  /** dwt inside the band's admission ceiling — the PRIORITY key, never the
   *  gate (band-fit first; an out-of-band dark hull still enters, last) */
  bandFit: boolean;
}

/** THE STALE COHORT, pure: registry-known dark hulls that WOULD be in the
 *  circle's capture set on their last known position. `staleFixes` is the
 *  caller's newest-stale-fix-per-hull read (rows older than the window,
 *  in-box); `registry` is the vessels rows the caller read (the universe —
 *  NEVER invent a hull). A hull is dark when her newest fix is older than
 *  the circle window (the caller's read is already window-excluded; the age
 *  is re-judged here so the predicate is pinnable) — or when no position
 *  row exists at all. A hull in `liveImos` (this run's swept, in-window
 *  set) NEVER enters: the window still sees her, she is on this board.
 *  Prioritized band-fit dwt first, then nearest to the load port on the
 *  last known position; capped at the pro-poll cohort's own fold. Pure, so
 *  the selection is pinnable without the vendor. */
export function selectRelightCohort(
  staleFixes: ReadonlyMap<number, { lat: number; lon: number; observed_at: string }>,
  registry: ReadonlyMap<number, { name: string | null; dwt: number | null }>,
  opts: {
    /** the load port — the "nearest" ordering's origin */
    center: { lat: number; lon: number };
    /** the capture union — the SAME authority the circle read answers to */
    circles: CaptureCircle[];
    bandMinDwt: number;
    /** the EDGE admission ceiling (part_loader_max_dwt ?? max_dwt) — the band-fit key */
    edgeCeilingDwt: number;
    /** this run's swept in-window hulls — never dark, never enter */
    liveImos?: ReadonlySet<number>;
    /** own-book/heard imos — already heard, never polled (the pro-poll's own skip) */
    skipImos?: ReadonlySet<number>;
    windowH?: number;
    now?: number;
    fold?: number;
  },
): RelightCohortEntry[] {
  const windowMs = (opts.windowH ?? CIRCLE_READ_WINDOW_H) * 3600_000;
  const now = opts.now ?? Date.now();
  const out: RelightCohortEntry[] = [];
  for (const [imo, reg] of registry) { // the REGISTRY is the universe — a hull the registry doesn't know NEVER enters (never invent)
    if (opts.skipImos?.has(imo)) continue;
    if (opts.liveImos?.has(imo)) continue; // in-window — she is ON this board already
    const dwt = reg.dwt ?? null;
    const bandFit = dwt != null && dwt >= opts.bandMinDwt && dwt <= opts.edgeCeilingDwt;
    const fix = staleFixes.get(imo);
    if (fix == null) {
      // the registry knows her and no position row exists — the never re-polled hull
      out.push({ imo, name: reg.name ?? `IMO ${imo}`, nm: Number.POSITIVE_INFINITY, dark: "no_position", fixAgeH: null, bandFit });
      continue;
    }
    const ageMs = now - Date.parse(fix.observed_at);
    if (!Number.isFinite(ageMs) || ageMs <= windowMs) continue; // the window still sees her — not dark
    if (!inCaptureSet(opts.circles, fix.lat, fix.lon)) continue; // her last known water is outside the capture set — she WOULD not be in it
    out.push({
      imo, name: reg.name ?? `IMO ${imo}`,
      nm: greatCircleNm([opts.center.lat, opts.center.lon], [fix.lat, fix.lon]),
      dark: "stale_fix", fixAgeH: ageMs / 3600_000, bandFit,
    });
  }
  out.sort((a, b) =>
    a.bandFit !== b.bandFit ? (a.bandFit ? -1 : 1) // band-fit dwt FIRST
    : a.nm !== b.nm ? a.nm - b.nm // then nearest to the load on the last known position (never-positioned sort last)
    : a.imo - b.imo); // stable
  return out.slice(0, opts.fold ?? LANE_INPUT_FOLD);
}

/** The chain's vendor-dark exclusion — the pro-poll's answered_empty
 *  doctrine exact: a hull asked THIS run the vendor could not see (no
 *  current transmission) is never re-asked this run — re-asking re-buys the
 *  SAME darkness. Per-run ONLY: the set starts empty at phase "start"; she
 *  may have come back on, and a LATER run re-asks her. The excluded are
 *  returned for the count, never silently skipped. */
export function relightAskSet(
  cohort: RelightCohortEntry[],
  vendorDark: ReadonlySet<number>,
): { ask: RelightCohortEntry[]; excluded: RelightCohortEntry[] } {
  const ask: RelightCohortEntry[] = [];
  const excluded: RelightCohortEntry[] = [];
  for (const c of cohort) (vendorDark.has(c.imo) ? excluded : ask).push(c);
  return { ask, excluded };
}

/** The vendor-dark miss set, pure: asked imos the vendor returned NO fix
 *  for (no current transmission). The relight poll's wrapper computes them
 *  here and returns them through proPollBudgeted's `answered_empty` seam —
 *  the chain set's doctrine applies (named, counted, never re-asked this
 *  run; a later run may re-ask — she may have come back on). */
export function vendorDarkMisses(asked: number[], answeredImos: ReadonlySet<number>): number[] {
  return asked.filter((i) => !answeredImos.has(i));
}

/* ───────────── golden-QA loop 3 (run 4a4f32ac): the discharge-ETA ROUTE-LEG
   prefetch — employed-passage legs route via the vendor cache ─────────────
   discharge_timing_unverifiable was the run's biggest golden killer: 117
   hulls, 10 goldens (OCEAN S→GEBUS, NEW LEVANT→LBKYE, AGORA→LYBEN, …), every
   one a foreign discharge port off the baked routing grid — routeNmMemo
   throws at BOTH x40-lane sites, no vendor ETA persisted, the hull died "the
   fix is unroutable to the discharge port". The instrument already existed
   (lib/ais/sea-route.ts, the PERMANENT sea_route_cache — a port-pair is
   bought once, ever); what was missing was the ENRICH-phase spend and the
   PRICE-phase cache read. Price stays vendor-free (X44.13b). */

/** The route prefetch's wall-clock share of the enrich slice's 300 s — the
 *  statics doctrine (90 s statics, 60 s pro-poll, 60 s here): deferrals are
 *  named and re-queued next slice, vendor misses named, and a cached leg is
 *  never re-bought (the cache-first read inside vendorSeaRouteNm IS the
 *  idempotency). */
const ROUTE_PREFETCH_BUDGET_MS = 60_000;

export interface RoutePrefetchLeg {
  imo: number;
  name: string;
  /** great-circle nm from the load — the cohort's own ordering (the pro-poll sort) */
  nm: number;
  /** the fix for employed-passage legs; X49.1 gate legs also route FROM a
   *  code-only origin (the resolution carried no coords — the vendor places
   *  the code, the same end the gate's cache ask uses, keys matching) */
  from: { lat: number; lon: number } | { unlocode: string };
  /** coordinates when the resolution carried them, else the code the vendor
   *  places — the SAME preference the price phase's cache read uses, so the
   *  keys match by construction */
  to: { lat: number; lon: number } | { unlocode: string };
  destCode: string;
  destText: string;
}

/** THE ROUTE COHORT, pure: the lane cohort (the pro-poll cohort by definition
 *  — band survivors, positioned, swept, window-capped, own-book skipped)
 *  carrying a destination that the X46.3 machinery resolved to a VOYAGE END
 *  (discharge_or_loading with a code). Waypoint/bunkering/open verdicts are
 *  looked THROUGH (X47.D.33c) — no leg is bought to a transit mark — and
 *  resolved WAYPOINT_PORTS members are excluded the same way. The caller
 *  resolves the distinct texts (deterministic waterfall first, the permanent
 *  cache for the residue — never a model call here). */
export function selectRoutePrefetchCohort(
  cohort: ProPollCohortEntry[],
  fixes: ReadonlyMap<number, { lat: number; lon: number; destination_text: string | null }>,
  resolvedDestFor: (text: string) => { code: string | null; lat: number | null; lon: number | null; purpose: string } | null,
): RoutePrefetchLeg[] {
  const out: RoutePrefetchLeg[] = [];
  for (const c of cohort) {
    const fix = fixes.get(c.imo);
    const text = fix?.destination_text?.trim();
    if (!fix || !text) continue; // nothing declared — no leg to buy
    const r = resolvedDestFor(text);
    if (r == null || r.code == null || r.purpose !== "discharge_or_loading") continue;
    if (WAYPOINT_PORTS.has(r.code.toLowerCase())) continue; // a resolved transit mark is not a discharge (X40.5b.2)
    out.push({
      imo: c.imo,
      name: c.name,
      nm: c.nm,
      from: { lat: fix.lat, lon: fix.lon },
      to: r.lat != null && r.lon != null ? { lat: r.lat, lon: r.lon } : { unlocode: r.code },
      destCode: r.code,
      destText: text,
    });
  }
  return out; // the cohort's own order — the budget spends from the front
}

export interface RoutePrefetchStats {
  /** cohort legs selected this slice */
  legs: number;
  /** already in the permanent cache — the repeat ask was FREE */
  cacheHits: number;
  /** bought from the vendor this slice */
  bought: number;
  /** asked, no route back (or a vendor error) — named in errors */
  vendorMisses: number;
  /** never asked — the budget ran out first; named, re-queued next slice */
  deferred: number;
  deferredNames: string[];
  errors: string[];
  not_configured: boolean;
}

/** The budgeted buyer — the ballast-prefetch pattern (pooled at 8, a shared
 *  deadline, the unstarted counted DEFERRED and named, bounded at 40).
 *  `route` is the seam: production wires vendorSeaRouteNm (cache-first — a
 *  bought leg is never re-bought, which is the idempotency); tests wire a
 *  stub. */
export async function routePrefetchBudgeted(
  legs: RoutePrefetchLeg[],
  opts: {
    budgetMs: number;
    concurrency?: number;
    route: (from: { lat: number; lon: number } | { unlocode: string }, to: { lat: number; lon: number } | { unlocode: string }) => Promise<{ nm: number; source: "cache" | "datalastic" } | null>;
  },
): Promise<RoutePrefetchStats> {
  const stats: RoutePrefetchStats = { legs: legs.length, cacheHits: 0, bought: 0, vendorMisses: 0, deferred: 0, deferredNames: [], errors: [], not_configured: false };
  const deadline = Date.now() + opts.budgetMs;
  const deferredNames: string[] = [];
  await pool(legs, opts.concurrency ?? 8, async (leg) => {
    if (Date.now() >= deadline) {
      stats.deferred++;
      if (deferredNames.length < 40) deferredNames.push(leg.name);
      return;
    }
    try {
      const r = await opts.route(leg.from, leg.to);
      if (r == null) {
        // the AIS vendor layer is off — a null is only ever "no apiKey"
        stats.not_configured = true;
        return;
      }
      if (r.source === "cache") stats.cacheHits++;
      else stats.bought++;
    } catch (e) {
      stats.vendorMisses++;
      if (stats.errors.length < 10) stats.errors.push(`${leg.name} ("${leg.destText}" → ${leg.destCode}): ${(e as Error).message.slice(0, 100)}`);
    }
  });
  stats.deferredNames = deferredNames;
  return stats;
}

/** X49.1 — THE GATE'S LEGS ride the same budgeted buy. Today's prefetch buys
 *  fix→destination for employed-passage hulls (the discharge-ETA fallback);
 *  the sea feasibility gate's legs are bought HERE too, one per lane-cohort
 *  hull, from her EXPECTED FREE POSITION to the order's load port:
 *    laden/employed (destination resolved to a voyage end) → discharge
 *      destination → POL — the X40 likely-open logic's openCoords origin;
 *    ballast/idle (nothing declared, waypoint, open marker, unresolved) →
 *      current fix → POL — she frees where she sits.
 *  The end preferences mirror the gate's cache asks exactly (resolution
 *  coords when held, else the code the vendor places; POL by the circle
 *  center's coordinates), so the keys match by construction. Same
 *  budgeted/deferred doctrine: the 60 s slice budget, DEFERRED named and
 *  re-queued, vendor misses named, cache-first idempotency — and the cohort
 *  is the lane cohort's own set, bounded. */
export function selectGatePrefetchLegs(
  cohort: ProPollCohortEntry[],
  fixes: ReadonlyMap<number, { lat: number; lon: number; destination_text: string | null }>,
  resolvedDestFor: (text: string) => { code: string | null; lat: number | null; lon: number | null; purpose: string } | null,
  loadEnd: { lat: number; lon: number },
  loadCode: string,
): RoutePrefetchLeg[] {
  const out: RoutePrefetchLeg[] = [];
  for (const c of cohort) {
    const fix = fixes.get(c.imo);
    if (!fix) continue;
    const text = fix.destination_text?.trim();
    const r = text ? resolvedDestFor(text) : null;
    if (text && r != null && r.code != null && r.purpose === "discharge_or_loading" && !WAYPOINT_PORTS.has(r.code.toLowerCase())) {
      out.push({
        imo: c.imo, name: c.name, nm: c.nm,
        // the resolution's coords when held, else the code the vendor
        // places — the gate's origin asks the same way
        from: r.lat != null && r.lon != null ? { lat: r.lat, lon: r.lon } : { unlocode: r.code },
        to: loadEnd,
        destCode: loadCode, destText: text, // the error line reads name ("origin" → POL)
      });
    } else {
      out.push({
        imo: c.imo, name: c.name, nm: c.nm,
        from: { lat: fix.lat, lon: fix.lon },
        to: loadEnd,
        destCode: loadCode, destText: "current fix",
      });
    }
  }
  return out; // the cohort's own order — the budget spends from the front
}

/** golden-QA loop 3: is this unresolved destination text the enrich batch's
 *  missing input? The price phase's dest-capture already knows the gazetteer
 *  and the dest_resolutions cache refused it; the remaining deterministic
 *  rungs are checked here SYNCHRONOUSLY so known non-ports never churn the
 *  queue — a range is a membership claim (X2.6), an open marker is a signal
 *  (X14.2b), and an artifact hit is a port the capture path simply never
 *  asked. Everything else is the model's residue (X46.3). */
export function queueableDestResidue(text: string): boolean {
  return matchPortCode(text) == null && matchRange(text) == null && matchOpenMarker(text) == null;
}

/** golden-QA loop 3: the dest_resolve_queue drain's bookkeeping, pure so it
 *  is pinnable. A queued text CLEARS when it is answered — a verdict banked
 *  in dest_resolutions (positive OR negative: a bought verdict is never
 *  re-bought, and the rejection verdict banks too) or a deterministic
 *  resolution in the drain itself (it never needed the model). Anything else
 *  stays with asked_at stamped — a transient model failure (call failed, id
 *  omitted, waterfall errored) is NOT a bought verdict and re-asks next
 *  slice (the X46.3 omission doctrine). */
export function destQueueDrainOutcome(
  queueTexts: string[],
  byText: ReadonlyMap<string, DestResolution>,
  bankedKeys: ReadonlySet<string>,
): { cleared: string[]; asked: string[] } {
  const cleared: string[] = [];
  const asked: string[] = [];
  for (const t of queueTexts) {
    const r = byText.get(t);
    if (bankedKeys.has(t) || (r != null && r.resolved_by !== "unresolved")) cleared.push(t);
    else asked.push(t);
  }
  return { cleared, asked };
}

/** X42.34 S3's band filter, extracted pure so it is pinnable — and so the
 *  X50.1 board ride is pinned AGAINST it: rows a warm basin's board serves
 *  answer to the SAME band judgment as swept rows (the board is the input,
 *  never the verdict). Mutates the two maps exactly like the inline loop
 *  always did: out-of-band and unsized hulls are DELETED from both.
 *  X46.1(c): on a capped stem an over-band hull up to the part-loader
 *  ceiling is KEPT as the EDGE cohort behind the widen-ask. */
export function applyBandFilter(
  vendorRows: Map<number, unknown>,
  sweptPos: Map<number, unknown>,
  registryByImo: Map<number, { name: string; dwt: number | null }>,
  band: { min_dwt: number; max_dwt: number; part_loader_max_dwt?: number | null },
): { bandDropped: string[]; unsizedHulls: string[]; edgeKept: string[] } {
  const bandDropped: string[] = [];
  const unsizedHulls: string[] = [];
  const edgeKept: string[] = [];
  const edgeCeiling = band.part_loader_max_dwt ?? band.max_dwt;
  for (const imo of [...vendorRows.keys()]) {
    const reg = registryByImo.get(imo);
    const dwt = reg?.dwt ?? null;
    const label = `${reg?.name ?? `IMO ${imo}`} (${dwt ?? "no dwt"})`;
    if (dwt == null) { unsizedHulls.push(label); vendorRows.delete(imo); sweptPos.delete(imo); continue; }
    if (dwt < band.min_dwt || dwt > edgeCeiling) { bandDropped.push(label); vendorRows.delete(imo); sweptPos.delete(imo); continue; }
    if (dwt > band.max_dwt) edgeKept.push(label); // over the cohort cap, inside the part-loader ceiling — kept, counted, named
  }
  return { bandDropped, unsizedHulls, edgeKept };
}

/** Stage timing. A run that dies at the platform ceiling writes NOTHING —
 *  no matching_run, no worker_runs — so the only way to learn WHERE it died is
 *  to say so as it goes. Two 504s were spent guessing; this is cheaper. */
function laneStamp(t0: number, label: string) {
  console.log(`[lane] +${((Date.now() - t0) / 1000).toFixed(1)}s ${label}`);
}

/** Golden-QA loop 4: the stage trail PERSISTS (audit_log) — a phase that
 *  dies at the platform ceiling leaves exactly where it died, never a
 *  silent timeout. Fire-and-forget; a failed trail write never costs the phase. */
function laneTrail(db: unknown, orderId: string, t0: number, label: string) {
  const plus_s = Math.round((Date.now() - t0) / 100) / 10;
  void import("@/lib/audit").then(({ appendAuditLog }) =>
    appendAuditLog(db as never, "lane:stage", { cargo_order_id: orderId, plus_s, stage: label }),
  ).catch(() => { /* the trail never blocks the phase */ });
}
import { portCoordsAny, ensureReachRadius } from "@/lib/ais/reachability";
import { resolvePlace } from "@/lib/engine/matching/resolve-place";
import { resolveDestinations, resolveDestinationDeterministic, cachedDestResolution, normalizeDestText, type DestResolution } from "@/lib/pipeline/dest-resolve";
import { matchOpenMarker } from "@/lib/discovery/open-markers";
import { matchRange } from "@/lib/engine/matching/ranges";
import { marketImpliedIdea, deskIdea } from "@/lib/engine/matching/implied-idea";
import { loadCountryPorts } from "@/lib/engine/matching/geo-match";
import { greatCircleNm } from "@/lib/engine/routing/geodesy";
import { circleToBox } from "@/lib/ais/stream";
import { ensureReachBasins, inCaptureSet, orderCaptureCircles, type CaptureCircle, type IsochroneRouteFn, type ReachBasinsDoc } from "@/lib/ais/isochrone";
import { matchPortCode, isRoutingPortCode } from "@/lib/engine/matching/candidates";
import { buildTonnagePool } from "@/lib/engine/matching/pool";
import { CLASS_PRESET } from "@/lib/engine/matching/cargo-funnel";
import { deadweightBand } from "@/lib/engine/matching/x40";
import { attachLanes, fireSignatureMineAims, SIGNATURE_MINE_AIM_LIMIT, type LaneInfo } from "@/lib/engine/matching/lanes";
import { principalDischPort } from "@/lib/engine/matching/principal-ports";
import { bunkerQuote } from "@/lib/engine/bunker";
import { runTonnageLane, sizeClassFor, type LaneFleetRow, type LaneOrder, type LaneEnv } from "@/lib/engine/matching/x40-lane";
import { synthesizeCancelling, basinKeyForPoint } from "@/lib/engine/matching/laycan-inference";
import { x40Config, reEntrantBasinAt } from "@/lib/engine/matching/x40-config";
import { type FindCandidate } from "@/lib/pipeline/vessel-find";
import { DatalasticProvider, AisNotConfigured, defaultProvider } from "@/lib/ais/provider";
import { nearestPort, warmPortCallIndex } from "@/lib/ais/port-calls";
import { RISK_AREAS, WAYPOINT_PORTS } from "@/lib/engine/matching/x40-config";
import { loadRiskAreas } from "@/lib/engine/matching/risk-gates";
import { pool } from "@/lib/concurrency";
import { runAisBatch } from "@/lib/ais/worker";

export interface LaneRunArgs {
  tenant_id: string;
  cargo_order_id: string;
  /** the charterer's freight idea ($/mt) — overrides the order's terms copy */
  freight_idea_usd_mt?: number;
  /** false → compute and return without persisting matching_runs (dry run) */
  persist?: boolean;
  /** absolute origin for the worker-to-worker dispatches this lane fires */
  origin: string;
  /** THE PHASE DECOMPOSITION (SOW: "the platform kills a route at 300 s
   *  regardless of our wishes, so an uncapped-time task must continue as a
   *  background job past the turn boundary... A task is done when the goal is
   *  served, never when a platform timer fires"). Each phase is a SEPARATE
   *  invocation with its own platform budget:
   *    start  — claim the intent, buy the fresh discovery slice
   *    enrich — statics + the lane-cohort pro-poll (golden-QA loop 2) + the
   *             dark-hull relight (golden-QA loop 3 final) + the route
   *             prefetch, in budgeted slices, until nothing is deferred
   *    price  — resolution, funnel, pricing, compose, persist the board
   *  Omitted = "start". The monolith that ran all of it in one invocation —
   *  and died at the ceiling writing nothing, twice — is dead.
   *  X55.4: the phases no longer self-dispatch. The resolution LOOP (X51)
   *  drives them as instrument executions — every non-terminal phase RETURN
   *  carries the `next` call spec, and the caller (the loop's lane
   *  capability) passes it back verbatim. The mechanics (cursors, slice
   *  windows, budgets) are exactly as built; what retired is the
   *  orchestration. */
  phase?: "start" | "enrich" | "price";
  /** runaway guard for the sliced enrich phase (the caller threads it) */
  depth?: number;
  /** golden-QA loop-3 residual #1 / X49.4 — the per-RUN answered-empty
   *  exclusion, threaded call-to-call exactly like the depth cursor: imos the
   *  pro-poll asked THIS run whose answer landed WITHOUT draught/
   *  destination. Their stored fix keeps missing the fields, so without the
   *  exclusion the nearest-first ask set re-asks the SAME hulls every slice
   *  while hundreds never get asked (live: "668 still unasked" flat across
   *  5 slices, one chunk 183 s of vendor contention). Per-run ONLY: a fresh
   *  RUN (phase "start") carries no set — the vendor's answer can change, a
   *  later run may re-ask. The enrich phase response carries the union in
   *  `next.answered_empty`; a caller that drops it re-asks once, the set
   *  rebuilds, and the note's count keeps it visible — never silent.
   *  Golden-QA loop 3 final: the dark-hull RELIGHT's vendor-dark misses
   *  (asked, no current transmission) ride the SAME set — a no-transmission
   *  answer IS the empty answer; never re-asked this run, a later run may
   *  re-ask (she may have come back on). */
  answered_empty?: number[];
  /** golden-QA loop 4: the price phase's WINDOW index (0-based) — the fold
   *  became a slicer. Slice 0 mints the run row; every further slice
   *  recomputes the SAME deterministic partition (laneSliceWindows) and
   *  composes only its own window. Omitted = slice 0 (the slice 0 response
   *  carries the next window in `next.lane_slice`). A re-entered slice whose
   *  window already persisted answers from the run row's slicing state
   *  instead of recomputing (X55.4 — the loop's overrun re-issue must be
   *  cheap and correct). */
  lane_slice?: number;
  /** golden-QA loop 4: the matching_runs row slice 0 minted, carried
   *  call-to-call so a later slice's candidates FK to the ONE run. Never set
   *  for slice 0: slice 0 with no run_id always mints a fresh run
   *  (a whole new run is the desk's intent then). */
  run_id?: string;
}

/** Status + body, so the HTTP route stays a thin adapter and the in-process
 *  caller reads the same shape without a fetch. */
export interface LaneRunResult {
  status: number;
  body: Record<string, unknown>;
}

/* ── X55.5: ENSURE-GEOMETRY-ON-ENTRY ─────────────────────────────────────
 * Basins are the control flow (X49.2 wins; the radius is demoted to the
 * named fallback). The lane's OLD entry precondition — a hard refusal when
 * reach_radius_nm was null (the X42.34 radius-keystone doctrine) — lost and
 * was struck in the X55.0 pass; the live damage was 482/495 orders unable
 * to enter the lane at all. The lane NEVER refuses entry for missing
 * geometry now: an order carrying neither reach_basins nor reach_radius_nm
 * computes its circle HERE, on entry. */

/**
 * The entry ensure. Basins FIRST (the X49.2 isochrone over the chokepoint
 * graph, its legs riding the permanent sea_route_cache); when the vendor
 * answers NO leg (dark or unconfigured) the legacy radial circle stands via
 * ensureReachRadius — NAMED in the returned notes either way. Both ensures
 * are freshness/inputs-keyed: a stored complete basin set whose inputs
 * (cancelling, load port, class) still match is NEVER recomputed — zero
 * route calls, zero writes (the ensure functions' own rule).
 *
 * `cancelling` is the lane's EFFECTIVE cancelling: the row's laycan_to when
 * parseable, else the X49.3 synthesized window the caller derived for a
 * spot/prompt stem. When it is null no budget can exist — the ensure
 * answers "unavailable", the notes say why, and the lane still enters (the
 * sea gate reports gates_inert, X49.3's own semantics).
 *
 * The result carries the geometry for the caller's IN-MEMORY order copy:
 * the persisted basins doc when the isochrone stands (a budget-cut field
 * persists complete:false and consumers refuse it — the doc, not the entry
 * list, says which), else the radius the fallback ensured.
 */
export async function ensureEntryGeometry(
  db: { from: (t: string) => unknown },
  order: {
    id: string;
    load_port?: string | null;
    reach_basins?: unknown;
    reach_radius_nm?: number | null;
    reach_inputs?: unknown;
    terms?: unknown;
  },
  opts: { cancelling: string | null; route?: IsochroneRouteFn; now?: Date },
): Promise<{
  reach_basins: ReachBasinsDoc | unknown;
  reach_radius_nm: number | null;
  source: "isochrone" | "radial_fallback" | "unavailable";
  recomputed: boolean;
  notes: string[];
}> {
  const notes: string[] = [];
  const iso = await ensureReachBasins(db, {
    id: order.id, laycan_to: opts.cancelling, load_port: order.load_port ?? null,
    reach_basins: order.reach_basins, terms: order.terms,
  }, { ...(opts.route ? { route: opts.route } : {}), ...(opts.now ? { now: opts.now } : {}) });
  notes.push(...iso.notes);
  if (iso.source === "isochrone") {
    return { reach_basins: iso.doc ?? order.reach_basins ?? null, reach_radius_nm: order.reach_radius_nm ?? null, source: "isochrone", recomputed: iso.recomputed, notes };
  }
  if (iso.source === "radial_fallback") {
    // the vendor answered NO graph leg — the legacy radial circle stands
    // beside, computed here and NAMED (X49.2's own fallback doctrine)
    const rr = await ensureReachRadius(db, {
      id: order.id, laycan_to: opts.cancelling, load_port: order.load_port ?? null,
      reach_radius_nm: order.reach_radius_nm ?? null, reach_inputs: order.reach_inputs ?? null, terms: order.terms,
    }, { ...(opts.now ? { now: opts.now } : {}) });
    notes.push(...rr.notes.map((n) => `the NAMED radial fallback: ${n}`));
    return { reach_basins: order.reach_basins ?? null, reach_radius_nm: rr.radius_nm ?? order.reach_radius_nm ?? null, source: "radial_fallback", recomputed: rr.recomputed, notes };
  }
  // unavailable: no cancelling, no load port, no POL coordinates, or the
  // write failed — the notes name which; the lane enters regardless
  return { reach_basins: order.reach_basins ?? null, reach_radius_nm: order.reach_radius_nm ?? null, source: "unavailable", recomputed: false, notes };
}

export async function runLaneForOrder(
  db: ReturnType<typeof supabaseAdmin>,
  args: LaneRunArgs,
): Promise<LaneRunResult> {
  const laneT0 = Date.now();
  const stamp = (label: string) => { laneStamp(laneT0, label); laneTrail(db, cargo_order_id, laneT0, label); };
  const phase: "start" | "enrich" | "price" = args.phase ?? "start";
  const depth = args.depth ?? 0;
  // golden-QA loop 4: the price phase's slice cursor. `lane_slice` wins; the
  // depth cursor still reads as a fallback for callers that carry only it
  // (X55.4: the loop's `next` spec carries both). The slice cap for the price
  // phase is the computed total_slices, still bounded by the route's MAX guard.
  let laneSlice = phase === "price" ? Math.max(0, args.lane_slice ?? depth) : 0;
  let carriedRunId = phase === "price" ? (args.run_id ?? null) : null;
  const secret = process.env.INGEST_WEBHOOK_SECRET ?? "";
  /* X55.4 — THE CHAIN RELAY IS RETIRED. This lane used to self-dispatch its
   * next phase (`dispatchPhase`: the start→enrich→price relay and the
   * enrich/price slice self-chains), stamped the handoff on
   * `lane_run_intents` (next_phase/next_depth/last_phase_at +
   * dispatch_confirmed_at) for the chain-watch cron to resurrect, and marked
   * it `done` at the terminal. All of that is gone: the resolution LOOP
   * (X51) drives the phases now — each invocation does exactly the phase it
   * was called with and RETURNS the drive-forward state (`next`), and the
   * loop's own run record (resolution_loops + loop_steps) is the durable
   * state. The 10-min intent claim below stays — one trigger = one run
   * (X42.33f), and the winner of it is a loop run, not a chain run. What
   * the chain-watch resurrection used to cover is the loop-wake sweep's
   * stalled-running resurrection now (lib/copilot/loop/wake.ts). */
  const tenant_id = args.tenant_id;
  const cargo_order_id = args.cargo_order_id;
  const persist = args.persist ?? true;
  return await withHeartbeat("tonnage-lane", async (): Promise<LaneRunResult> => {
      // ---- the order
      const { data: co, error: coErr } = await db
        .from("cargo_orders")
        .select("id, stem_qty, tolerance, option_direction, sf, laycan_from, laycan_to, load_port, disch_port, terms, load_lat, load_lon, disch_lat, disch_lon, reach_radius_nm, reach_inputs, reach_basins, sweep_log")
        .eq("id", cargo_order_id)
        .eq("tenant_id", tenant_id)
        .maybeSingle();
      if (coErr) throw new Error(`cargo_order read: ${coErr.message}`);
      if (!co) return { status: 404, body: { error: "no such cargo order for this tenant" } };

      /* X55.4: PRICE-SLICE RE-ENTRY. The loop drives the slices now, and the
       * drive contract is "call again with `next`" — a call that arrives for a
       * slice whose window ALREADY persisted (the overrun re-issue: the
       * synchronous answer timed out caller-side, the slice completed
       * untethered, the loop parked on a timer and re-issued the same call)
       * must not recompute a persisted window. The run row's slicing cursor
       * answers cheaply: skip ahead to the first unpersisted slice. The FINAL
       * slice never short-circuits — its end-of-run fires (the verifier poll,
       * the ladder enqueue, the signature-mine aims) are why it runs. */
      if (phase === "price" && carriedRunId != null) {
        try {
          const { data: runRow } = await db
            .from("matching_runs")
            .select("stages")
            .eq("id", carriedRunId).eq("tenant_id", tenant_id)
            .maybeSingle();
          const slicing = ((runRow?.stages ?? {}) as Record<string, unknown>).slicing as { total_slices?: number; completed?: number } | undefined;
          const completed = typeof slicing?.completed === "number" ? slicing.completed : null;
          const totalSlicesKnown = typeof slicing?.total_slices === "number" ? slicing.total_slices : null;
          if (completed != null && totalSlicesKnown != null && completed > laneSlice && laneSlice < totalSlicesKnown - 1) {
            return { status: 202, body: {
              status: "in_progress", phase_completed: `price[${laneSlice}]`,
              run_id: carriedRunId,
              next_phase: "price",
              next: { phase: "price", depth: 0, lane_slice: Math.min(completed, totalSlicesKnown - 1), run_id: carriedRunId },
              slicing: { window: LANE_INPUT_FOLD, total_slices: totalSlicesKnown, completed },
              detail: `price slice ${laneSlice} already persisted against run ${carriedRunId} (${completed}/${totalSlicesKnown} complete) — the re-entry skipped the recompute (X55.4); call again with \`next\``,
            } };
          }
        } catch { /* a blind re-entry read never blocks the phase — the slice recomputes, idempotent by delete-before-insert */ }
      }

      // X42.33(f): ONE TRIGGER = ONE RUN — claimed at phase "start" ONLY.
      // The follow-on enrich/price invocations ARE the claimed run continuing
      // (driven by the resolution loop now, X55.4 — each with its own platform
      // budget per the SOW's background-continuation rule); making them
      // re-claim would deadlock the run against its own intent.
      /** X44.13(e): a start that FAILS VALIDATION after claiming must RELEASE
       *  the claim — the live case (Novo/Bizerte, no reachability circle) held
       *  the window for 10 minutes with re-triggers refused. A run that never
       *  started never consumed the window. */
      let releaseClaim: (() => Promise<void>) | null = null;
      if (phase === "start") {
        const windowStart = new Date(Math.floor(Date.now() / (10 * 60_000)) * (10 * 60_000)).toISOString();
        const { error: intentErr } = await db.from("lane_run_intents").insert({
          tenant_id, cargo_order_id, window_start: windowStart,
        });
        if (intentErr) {
          if (intentErr.code === "23505") {
            return { status: 409, body: {
              refused: true,
              reason: `a run for this order is already claimed in the pacing window starting ${windowStart} — one trigger = one run (X42.33f); the winner's run is the one that stands`,
              window_start: windowStart,
            } };
          }
          throw new Error(`run-intent claim: ${intentErr.message}`);
        }
        releaseClaim = async () => {
          try {
            await db.from("lane_run_intents").delete()
              .eq("tenant_id", tenant_id).eq("cargo_order_id", cargo_order_id).eq("window_start", windowStart);
          } catch { /* a leaked claim self-expires with the window — the release is best-effort */ }
        };
      }
      const terms = (co.terms ?? {}) as Record<string, unknown>;
      // X42.33(a): the COLUMN is the writer-backed value (0092); the terms
      // regex stays as the fallback for pre-column rows
      const optionRaw = `${terms.option_direction ?? terms.option ?? ""}`.toLowerCase();
      const optionDirection = co.option_direction === "owners" || co.option_direction === "charterers"
        ? co.option_direction as "owners" | "charterers"
        : /molchopt|charterer/.test(optionRaw) ? "charterers" as const
        : /moloo|owner/.test(optionRaw) ? "owners" as const
        : null;
      // X42.21(a): an explicit vessel-size band on the order WINS over
      // derivation — "38,000-45,000 DWT" IS the requirement; deriving from a
      // stem would produce a DIFFERENT band (39,680-41,800 was the walkthrough's)
      const explicitMin = typeof terms.dwt_min === "number" && terms.dwt_min > 0 ? terms.dwt_min : null;
      const explicitMax = typeof terms.dwt_max === "number" && terms.dwt_max > 0 ? terms.dwt_max : null;
      // X42.21(a) extended: a CLASS NAME is an explicit band too. "panamax
      // from argentina upriver to venezuela wheat" carries no tonnage figure
      // because the class IS the figure — the live order 84bb84d7 was refused
      // ("no stem quantity and no dwt_min") with the answer sitting in
      // vessel_class. Numbers still win when the desk gives them.
      const classWindow = explicitMin == null && explicitMax == null
        ? classDwtWindow(terms.vessel_class as string | null)
        : null;
      const explicitBand = explicitMin != null && explicitMax != null
        ? { min_dwt: explicitMin, max_dwt: explicitMax }
        : classWindow
        ? { min_dwt: classWindow.min_dwt, max_dwt: classWindow.max_dwt }
        : null;
      // X42.21(b): the honest port refusal is not a refusal to WORK — a
      // country-named discharge runs on its principal port, flagged on every
      // row; a genuinely ambiguous one asks the desk as the run's headline
      const dischAssumption = !co.disch_port ? principalDischPort((terms.disch_text as string | null) ?? null) : null;
      // X42.33(m)(i): the SF ladder — stated SF wins verbatim; else the
      // commodity_sf doctrine table with the assumption NAMED; else
      // unconfirmed. The resolved m³/mt rides order.stowage_factor, the
      // provenance rides sf_note into the band notes.
      const cargoText = (terms.commodity as string | null) ?? (terms.cargo as string | null) ?? null;
      const sfLadder = await resolveStowageFactor(db, { stowage_factor: (co.sf as number | null) ?? null, cargo_text: cargoText });
      // ── X44.1: THE CARGO SPEC, before any vessel is filtered ──
      // What does this cargo actually need? Quantity regime (a FCC clause is
      // a floor with an open ceiling), SF → required cubic, the load port's
      // allowed draft, and from those the implied classes — whose CONSTANTS
      // and SPEED then drive the band and the geometry instead of a
      // fleet-wide supramax default. This is what turned 146 in-circle
      // coasters into 11 on the live Orlivka run.
      // register_order persists the desk's verbatim line under `raw` — reading
      // only terms_text/text found nothing, so the FCC clause was invisible and
      // the band kept its ceiling. Read all three; the clause is the whole
      // point of the spec.
      const termsText = [terms.raw, terms.terms_text, terms.text, terms.cargo]
        .filter((x): x is string => typeof x === "string" && x.length > 0).join(" ").trim();
      // read the load berth's curated maximum directly — the spec is built
      // before the port-draft map, and the spec needs the draft to size the
      // floor (X44.2: intake at THAT draft is what qualifies a hull)
      let loadMaxDraft: number | null = null;
      if (co.load_port) {
        const { data: lp } = await db.from("ports").select("max_draft_m").eq("unlocode", co.load_port as string).maybeSingle();
        loadMaxDraft = (lp?.max_draft_m as number | null) ?? null;
      }
      const cargoSpec = buildCargoSpec({
        qty_mt: ((co.stem_qty as number | null) ?? explicitMin ?? (classWindow ? classWindow.min_dwt : 0)) as number,
        qty_max_mt: (terms.qty_max as number | null) ?? null,
        tolerance: (co.tolerance as number | null) ?? null,
        sf: (co.sf as number | null) ?? sfLadder.sfM3mt,
        terms_text: termsText,
        allowed_draft_m: loadMaxDraft,
        fresh_water: /\bfw\b|fresh\s*water|\briver\b/i.test(termsText),
      });
      const specClass = classByName((terms.vessel_class as string | null) ?? null)
        ?? (cargoSpec.implied_min_dwt != null ? classFor(cargoSpec.implied_min_dwt) : null);
      const order: LaneOrder = {
        // X42.21(a): a vessel-size order may carry NO stem quantity — the
        // pricing stem then falls to the band's floor, named, never invented
        qty_mt: ((co.stem_qty as number | null) ?? explicitMin ?? (classWindow ? classWindow.min_dwt : null)) as number,
        tolerance: (co.tolerance as number | null) ?? null,
        option_direction: optionDirection,
        stowage_factor: sfLadder.sfM3mt,
        sf_note: sfLadder.note,
        // X44.1/X44.2: the spec's minimum is what a hull must LIFT
        min_parcel_mt: cargoSpec.quantity.min_mt,
        load_fresh_water: cargoSpec.fresh_water,
        vessel_class: (terms.vessel_class as string | null) ?? null,
        commodity: cargoText,
        load_port: co.load_port as string,
        disch_port: (co.disch_port as string | null) ?? dischAssumption?.code ?? undefined,
        disch_assumed: dischAssumption != null,
        // X44.1 — the spec's own band inputs, so the lane derives the SAME band
        // lane-run just used to filter the swept pool (it used to re-derive
        // supramax's 1,300 t on a coaster stem and re-exclude them)
        ...(specClass ? { constants_mt: specClass.constants_mt } : {}),
        open_ceiling: cargoSpec.quantity.max_mt == null,
        dwt_band: explicitBand,
        laycan_from: co.laycan_from as string | null,
        laycan_to: co.laycan_to as string | null,
        needs_geared: terms.needs_geared === true ? true : undefined,
        max_age_y: (terms.max_age_years as number | null) ?? null,
        // X42.33(i): a ranged load's member set — the funnel prices her
        // nearest member, never the desk's hand-pick. X55.10: the members are
        // gazetteer-keyed; their coordinates ride for the coordinate-snap.
        load_members: ((terms.load_range as { members?: string[] } | null)?.members?.length ? (terms.load_range as { members: string[] }).members : null),
        load_member_coords: ((terms.load_range as { member_coords?: Record<string, { lat: number; lon: number }> } | null)?.member_coords ?? null),
        freight_idea_usd_mt: args.freight_idea_usd_mt ?? (terms.freight_idea_usd_mt as number | null) ?? null,
      };
      if (!(order.qty_mt > 0)) {
        if (releaseClaim) await releaseClaim(); // X44.13(e): a run that never started never consumed the window
        return { status: 400, body: {
          error: "the order carries no stem quantity and no dwt_min band floor — the lane needs one of them to price against (re-register with qty_mt or dwt_min/dwt_max)",
        } };
      }

      const cfg = x40Config();
      const routeNm = (from: PortRef, to: PortRef) => routeBetween(from, to).distance_nm;

      // X42.34(S5): the curated port maxima for the draft gate, read once
      const portMaxDraft = new Map<string, number | null>();
      {
        const codes = [co.load_port, co.disch_port].filter((c): c is string => typeof c === "string" && !!c);
        if (codes.length) {
          const { data: portRows, error: pErr } = await db.from("ports").select("unlocode, max_draft_m").in("unlocode", codes);
          if (pErr) throw new Error(`ports max_draft read: ${pErr.message}`);
          for (const c of codes) portMaxDraft.set(c, null);
          for (const r of portRows ?? []) portMaxDraft.set(r.unlocode as string, (r.max_draft_m as number | null) ?? null);
        }
      }

      // ---- the band first (it decides the sweep windows) — the desk's
      // explicit range used verbatim, never re-derived from a stem (X42.21a)
      // X42.33(n) applied to the LADEN LEG. This passed bare code strings to
      // the router, so a port the baked artifact never heard of (UAORL,
      // SYLTK, TNBIZ, VEPBL — all resolved, all real, all gazetteer-only)
      // threw, ladenNm stayed null, and with no laden leg NOTHING prices:
      // the board came back with zero candidates and "fixability UNPRICED —
      // discharge port needed" while the discharge port sat on the order.
      // The gazetteer carries {lat, lon}; the router's coordinate-snap routes
      // on those. Identity and routability are different things, and this is
      // where the split was being lost. (Found running three real orders.)
      const laneRef = async (code: string | null | undefined, lat: unknown, lon: unknown): Promise<PortRef | string | null> => {
        if (!code) return null;
        if (isRoutingPortCode(code)) return code;           // the baked graph knows her
        const la = typeof lat === "number" ? lat : null;
        const lo = typeof lon === "number" ? lon : null;
        if (la != null && lo != null) return { code, lat: la, lon: lo };
        const g = await portCoordsAny(db, code);            // gazetteer / registry fallback
        return g ? { code, lat: g.lat, lon: g.lon } : code; // no coords → let the router say so
      };
      const loadRef = await laneRef(order.load_port, co.load_lat, co.load_lon);
      const dischRef = order.disch_port ? await laneRef(order.disch_port, co.disch_lat, co.disch_lon) : null;
      let ladenNm: number | null = null;
      let ladenNote: string | null = null;
      if (dischRef) {
        try {
          ladenNm = routeNm(loadRef as PortRef, dischRef as PortRef);
          if (typeof loadRef !== "string" || typeof dischRef !== "string") {
            ladenNote = `laden leg ${Math.round(ladenNm)} nm routed by coordinate-snap — ${[
              typeof loadRef === "string" ? null : `load ${order.load_port}`,
              typeof dischRef === "string" ? null : `discharge ${order.disch_port}`,
            ].filter(Boolean).join(" and ")} are gazetteer places the baked graph never heard (X42.33n)`;
          }
        } catch (e) {
          ladenNm = null;
          ladenNote = `laden leg UNROUTABLE (${order.load_port}→${order.disch_port}): ${(e as Error).message.slice(0, 140)} — every candidate stays unpriced, and this is the reason`;
        }
        // ---- THE VENDOR FALLBACK (Artem, 2026-08-09). The grid is a 0.25°
        // raster: a berth 300 km up the Paraná is 132 nm from water it
        // believes in, and no coordinate-snap can bridge that. Datalastic's
        // sea-route API can (Rosario→Puerto Cabello: 4,852 nm, measured), and
        // the permanent cache makes the second ask free. Grid first — it is
        // sub-millisecond and in-process; the vendor is the authority only
        // where the grid is blind.
        if (ladenNm == null && loadRef != null && dischRef != null) {
          try {
            // a bare-code ref means WE hold no coordinates for the port
            // (5,751 gazetteer rows carry geo NULL — VEPBL, order 3's
            // discharge, is one). The vendor's own port table may still place
            // it, and when it does the resolved point writes back to
            // ports.geo, healing the gazetteer for every later run.
            const asEnd = (ref: PortRef | string) =>
              typeof ref === "string" ? { unlocode: ref } : { lat: ref.lat, lon: ref.lon };
            const vr = await vendorSeaRouteNm(db, asEnd(loadRef), asEnd(dischRef));
            if (vr != null) {
              ladenNm = vr.distance_nm;
              ladenNote = `laden leg ${Math.round(ladenNm).toLocaleString()} nm VENDOR-routed (${vr.source === "cache" ? "cached — no call spent" : "Datalastic, now cached"}) — the baked grid cannot reach ${order.load_port}→${order.disch_port} (off-raster water, e.g. an uncarved river)`;
            }
          } catch (e) {
            ladenNote = `${ladenNote} · vendor route also failed: ${(e as Error).message.slice(0, 120)}`;
          }
        }
      }
      // ONE laden leg for the whole run. The lane used to route its own from
      // bare codes and get null for every gazetteer-only port, which is what
      // made all three desk boards come back empty while this value sat here,
      // correct, the whole time.
      order.laden_nm = ladenNm;
      // and the coordinates behind both ends, so every routing call site below
      // can snap the same way this one just did. Four separate sites re-derived
      // a leg from bare codes and four separate stages failed on the same
      // gazetteer-only ports: the lane's laden leg, the funnel's ballast leg to
      // the load port, the funnel's laden leg, and the band's constants regime.
      if (co.load_lat != null && co.load_lon != null) {
        order.load_coords = { lat: co.load_lat as number, lon: co.load_lon as number };
      }
      if (co.disch_lat != null && co.disch_lon != null) {
        order.disch_coords = { lat: co.disch_lat as number, lon: co.disch_lon as number };
      }

      // X42.33(p): never an unpriced board by default. The desk's own number
      // always wins and is labelled DESK; absent one, the ladder derives an
      // idea — vault benchmark at matching coordinates first, then the
      // evidence plane's quotes (geography-resolved, scaled, staleness-
      // weighted). Placed here because the scalings need the laden distance.
      stamp("laden leg routed — deriving the freight idea");
      let ideaNote: string | null = null;
      if (order.freight_idea_usd_mt != null) {
        ideaNote = deskIdea(order.freight_idea_usd_mt).basis;
      } else {
        const { map: countryPorts } = await loadCountryPorts(db);
        const implied = await marketImpliedIdea(db, {
          tenant_id,
          load_port: order.load_port,
          disch_port: order.disch_port ?? null,
          load_text: (terms.load_text as string | null) ?? null,
          disch_text: (terms.disch_text as string | null) ?? null,
          countryPorts,
          gaz: gazetteerCached(), // X55.10: the range rung's membership is the gazetteer's (warmed at entry)
          order_nm: ladenNm,
          order_qty_mt: order.qty_mt,
          segment: order.vessel_class ?? null,
          cargo: cargoText,
          routeNmFor: (a, b) => { try { return routeNm(a, b); } catch { return null; } },
        });
        if (implied) {
          order.freight_idea_usd_mt = implied.usd_mt;
          ideaNote = `freight idea $${implied.usd_mt}/mt — ${implied.basis}`;
        } else {
          ideaNote = "no desk freight idea, and no vault benchmark or quote evidence near these coordinates to imply one — the board is COST-RANKED (breakeven order), not cleared against a rate; the gap is the answer (X42.33p)";
        }
      }
      const band = explicitBand != null
        ? {
            min_dwt: explicitBand.min_dwt, max_dwt: explicitBand.max_dwt, constants_mt: 0,
            regime: "deadweight" as const, branch: "fixed_stem" as const, option_direction: optionDirection, widened_down: false,
            // X46.1(c): the desk's explicit band wins VERBATIM (X42.21a) — no
            // part-loader admission past a range the desk set by hand
            part_loader_max_dwt: null,
            notes: [classWindow
              ? `band ${explicitBand.min_dwt.toLocaleString()}–${explicitBand.max_dwt.toLocaleString()} dwt from the order's CLASS "${classWindow.cls}" (X42.21a ext.: a class name IS a deadweight requirement; the pricing stem falls to the band floor, named, never invented)`
              : `explicit order band ${explicitBand.min_dwt.toLocaleString()}–${explicitBand.max_dwt.toLocaleString()} dwt — the desk's range used verbatim (X42.21a), never re-derived from a stem`],
          }
        : deadweightBand(
            {
              qty_mt: order.qty_mt, tolerance: order.tolerance, option_direction: order.option_direction,
              stowage_factor: order.stowage_factor, laden_nm: ladenNm, geared: order.needs_geared === true,
              vessel_class: order.vessel_class,
              // X44.1 — the spec drives the band: an open ceiling stays open,
              // and the constants are the resolved class's, not supramax's
              open_ceiling: cargoSpec.quantity.max_mt == null,
              ...(specClass ? { constants_mt: specClass.constants_mt } : {}),
            },
            cfg,
          );
      if (order.sf_note) band.notes.push(order.sf_note);
      for (const n of cargoSpec.notes) band.notes.push(`cargo spec (X44.1): ${n}`);

      stamp("order + cargo spec + band derived");
      // ---- S1, X44.5(a): DISCOVERY IS THE VENDOR'S, RESOLUTION IS OURS.
      // Artem, 2026-08-09, on catching the old algo still running: "the first
      // step is Datalastic surfaces all the vessels inside the area; we
      // resolve these vessels against our database; if the database does not
      // resolve some, we go for Datalastic and enrich." The superseded
      // X42.34-S1 flow read STORED positions and merely dispatched the fresh
      // sweep for later — a board composed from yesterday's sea. Now the run
      // OPENS by buying fresh tiles itself (nearest the load port first —
      // that is where laycan-feasible tonnage physically is), inline and
      // capped so the 300 s also fits resolution, enrichment and pricing;
      // the chain still finishes whatever the inline slice could not buy.
      // The vessel_positions table is the RESOLUTION/behavioural layer
      // (identity, statics, history, the fixes the inline sweep just wrote) —
      // never again the discovery source.
      if (!process.env.DATALASTIC_API_KEY) {
        if (releaseClaim) await releaseClaim(); // X44.13(e)
        return { status: 500, body: { error: "DATALASTIC_API_KEY not configured — the market-wide sweep cannot run" } };
      }
      const resliceLog: string[] = [];
      const vendorRows = new Map<number, FindCandidate>();
      const sweptPos = new Map<number, { lat: number; lon: number; draught_m: number | null; destination_text: string | null; observed_at: string }>();
      let circleNote: string | null = null;
      // ── X55.5: ENSURE-GEOMETRY-ON-ENTRY ────────────────────────────────
      // Basins are the control flow (X49.2 wins; the radius is demoted to the
      // named fallback). The X42.34 radius-first hard refusal that stood here
      // LOST — struck in the X55.0 pass — and while it stood it kept 482/495
      // live orders out of the lane. The lane NEVER refuses entry for missing
      // geometry now: the circle computes on entry, below.
      // (a) the POL's own coordinates, healed onto the row when the port
      //     resolves (the artifact, then the gazetteer — X42.27c; never a
      //     guessed POL). Rows predating the 0090 column write carry nulls.
      if (co.load_port && (co.load_lat == null || co.load_lon == null)) {
        try {
          const pol = await portCoordsAny(db, co.load_port as string);
          if (pol) {
            co.load_lat = pol.lat; co.load_lon = pol.lon;
            order.load_coords = { lat: pol.lat, lon: pol.lon };
            const { error: healErr } = await db.from("cargo_orders").update({ load_lat: pol.lat, load_lon: pol.lon }).eq("id", co.id as string);
            resliceLog.push(`entry geometry: load port ${co.load_port} coordinates healed onto the order (${pol.lat}, ${pol.lon}) — the row predated the registration-time write${healErr ? `; the PERSIST failed (${healErr.message}) — the run rides the resolved point regardless (named)` : ""} (X55.5)`);
          }
        } catch (e) {
          resliceLog.push(`entry geometry: the load-coords heal failed (${(e as Error).message.slice(0, 120)}) — named; the run continues on what the order carries`);
        }
      }
      // The ONLY refusal left: no load port AND no coordinates — nothing to
      // hang a circle on, and a POL is never guessed (X47.E1: an order that
      // never parsed has nothing to resolve). A missing ORDER FACT, not
      // missing geometry — the geometry itself computes on entry below.
      if (co.load_port == null && (co.load_lat == null || co.load_lon == null)) {
        if (releaseClaim) await releaseClaim(); // X44.13(e): a run that never started never consumed the window
        return { status: 400, body: {
          error: "the order carries no load port and no load coordinates — nothing to hang a circle on (X47.E1: an order that never parsed has nothing to resolve; re-register with a resolved load port). X55.5: the lane NEVER refuses for missing GEOMETRY — basins/radius compute on entry",
        } };
      }
      const circleCenter = { lat: co.load_lat as number, lon: co.load_lon as number };
      // (a2) X55.10 — the gazetteer is the lane's port-identity plane now:
      //      range membership (the pool), the POL-coords fallbacks, the
      //      re-entrant basin, and the port-call attribution index all read
      //      it. Warmed ONCE here; a failed read is named and each consumer
      //      degrades loudly — never back to the demoted routing artifact.
      let gazOk = true;
      try {
        await loadGazetteer(db);
        await warmPortCallIndex(db);
      } catch (e) {
        gazOk = false;
        resliceLog.push(`gazetteer warm failed (${(e as Error).message.slice(0, 120)}) — range membership, port attribution and the POL-coords fallback run degraded this run, named (X55.10)`);
      }
      // (b) the cancelling the reach budget tests against: the row's
      //     laycan_to, else the X49.3 SYNTHESIZED window for a spot/prompt
      //     stem — pulled to entry so the geometry can stand (the lane-time
      //     synthesis below still stamps the order for the sea gate; when
      //     nothing synthesizes either, the lane still enters and the gate
      //     reports gates_inert — X49.3's own semantics).
      let entryCancelling: string | null = Number.isFinite(Date.parse((co.laycan_to as string | null) ?? "")) ? co.laycan_to as string : null;
      if (entryCancelling == null) {
        try {
          const entrySynth = await synthesizeCancelling(db, {
            text: [termsText, terms.laycan_text_from, terms.laycan_text_to]
              .filter((x): x is string => typeof x === "string" && x.trim() !== "")
              .join(" "),
            basin: Number.isFinite(circleCenter.lat) ? basinKeyForPoint(circleCenter.lat, circleCenter.lon) : null,
            size_class: sizeClassFor(Math.round((band.min_dwt + band.max_dwt) / 2)),
          });
          if (entrySynth) {
            entryCancelling = entrySynth.to;
            resliceLog.push(`entry geometry reads the SYNTHESIZED cancelling ${entrySynth.to} (rule ${entrySynth.rule}) — a spot/prompt stem's window exists before the gates need it (X49.3, pulled to entry by X55.5; the lane-time stamp below still labels it for the sea gate)`);
          }
        } catch (e) {
          resliceLog.push(`entry cancelling synthesis failed (${(e as Error).message.slice(0, 120)}) — the geometry ensure runs on the stated laycan alone (named)`);
        }
      }
      // (c) the geometry itself — basins FIRST (the vendor-cached chokepoint
      //     graph), the legacy radial circle the NAMED fallback when the
      //     vendor is dark. A stored complete basin set whose inputs still
      //     match is NEVER recomputed (the ensure functions' own
      //     freshness/inputs key — zero route calls, zero writes).
      let circleRadius = (co.reach_radius_nm as number | null) ?? null;
      try {
        const geo = await ensureEntryGeometry(db, {
          id: co.id as string, load_port: (co.load_port as string | null) ?? null,
          reach_basins: co.reach_basins, reach_radius_nm: circleRadius,
          reach_inputs: (co as Record<string, unknown>).reach_inputs ?? null, terms: co.terms,
        }, { cancelling: entryCancelling });
        for (const n of geo.notes) resliceLog.push(`entry geometry: ${n}`);
        co.reach_basins = geo.reach_basins as typeof co.reach_basins;
        if (geo.reach_radius_nm != null) { circleRadius = geo.reach_radius_nm; co.reach_radius_nm = geo.reach_radius_nm; }
        if (geo.recomputed) {
          resliceLog.push(geo.source === "isochrone"
            ? "entry geometry: the order carried no usable basin set — the isochrone was computed ON ENTRY and persisted (X55.5: basins are the control flow, X49.2)"
            : "entry geometry: the isochrone could not stand — the RADIAL circle stands as the named fallback, ensured on entry (X49.2/X55.5)");
        }
      } catch (e) {
        resliceLog.push(`entry geometry ensure failed (${(e as Error).message.slice(0, 120)}) — the lane still enters on what the order carries (named, never silent; X55.5)`);
      }
      // golden-QA loop 4: a price slice past 0 should ALWAYS carry its run_id
      // (the loop's drive contract threads it through `next`, X55.4). A call
      // that lost it still must NOT mint a second board — adopt the order's
      // in-progress sliced run; with no adoptable run the honest recovery is
      // a fresh run from slice 0.
      if (phase === "price" && persist && laneSlice > 0 && carriedRunId == null) {
        const { data: latest } = await db
          .from("matching_runs")
          .select("id, stages")
          .eq("tenant_id", tenant_id)
          .eq("cargo_order_id", cargo_order_id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        const sl = ((latest as { stages?: { slicing?: { completed?: number; total_slices?: number } } } | null)?.stages)?.slicing;
        if (latest?.id && sl?.total_slices != null && (sl.completed ?? 0) < sl.total_slices) {
          carriedRunId = latest.id as string;
          resliceLog.push(`price slice ${laneSlice}: no run_id on the call (the drive contract threads it through \`next\`, X55.4) — adopted the order's in-progress sliced run ${latest.id} (${sl.completed ?? 0}/${sl.total_slices} slices done); the window's delete-before-insert keeps the overlap idempotent`);
        } else {
          resliceLog.push(`price slice ${laneSlice}: no run_id and no in-progress sliced run to adopt — restarting from slice 0 (a fresh run; the orphaned call is named, never silent)`);
          laneSlice = 0;
        }
      }
      // X49.2: the CAPTURE set — the basin-budget isochrone's circles when
      // the order carries a complete reach_basins set, else the ONE legacy
      // radial circle (the named fallback). circleCenter/circleRadius stay
      // the LOAD PORT's below: the cohort ordering, the likely-open origin and
      // the fix-anchoring remain POL-relative — only capture unions basins.
      const captureCircles = orderCaptureCircles({
        load_lat: co.load_lat as number, load_lon: co.load_lon as number,
        reach_radius_nm: co.reach_radius_nm as number,
        reach_basins: (co as Record<string, unknown>).reach_basins,
      }) ?? (circleRadius != null
        ? [{ ...circleCenter, radius_nm: circleRadius, basin: null }]
        : []); // X55.5: no cancelling at all → NO circle is invented — capture is EMPTY, named below, and the sea gate reports gates_inert (X49.3)
      {
        const basinsNamed = captureCircles.filter((c) => c.basin != null);
        resliceLog.push(
          captureCircles.length === 0
            ? "capture is EMPTY this run — no reachability geometry could stand on entry (no cancelling: nothing stated, nothing synthesized); the lane STILL composes, the sea gate reports gates_inert (X49.3), nothing is swept and nothing is invented (X55.5)"
            : basinsNamed.length === captureCircles.length && basinsNamed.length > 0
            ? `capture rides ${captureCircles.length} basin circle(s) — the X49.2 isochrone (${captureCircles.map((c) => `${c.basin} ${c.radius_nm} nm`).join(", ")}); the legacy radius is the fallback, not the sweep`
            : `capture rides the LEGACY radial circle (${Math.round(captureCircles[0].radius_nm).toLocaleString()} nm from the load) — no complete reach_basins on the order (named fallback, X49.2; the commission computes the set on its next slice)`);
      }
      // ── X50.1: THE BASIN-BOARD CONSULT — the market plane, read BEFORE any
      // re-derivation. Per basin circle (the X49.2 reach_basins set), the
      // standing board answers what is warm and order-independent there:
      // membership, positions, statics, dest resolutions, contacts — each
      // layer with its freshness stated. A WARM basin (the book has members
      // and the newest member fix is inside the X50.3 position SLA) RIDES
      // the board: the commission buys ZERO tiles for it and the circle read
      // below joins the book's rows directly instead of re-scanning the box.
      // A COLD basin falls back to today's commission path exactly — named,
      // with the staleness that made it cold. THE BOARD IS THE INPUT, NEVER
      // THE VERDICT: every order-specific gate below (type, statics, band,
      // draft, sea-ETA vs cancelling, behavioral) judges board-served rows
      // exactly like swept ones.
      const basinBoards = new Map<string, BasinBoard>();
      for (const c of captureCircles) {
        if (c.basin == null || basinBoards.has(c.basin)) continue;
        try {
          basinBoards.set(c.basin, await readBasinBoard(db as never, c.basin, { tenantId: tenant_id }));
        } catch (e) {
          resliceLog.push(`X50.1: the board read for ${c.basin} FAILED (${(e as Error).message.slice(0, 120)}) — the basin is treated COLD and rides the commission path (named, never silent; warmth is never fabricated off a blind read)`);
        }
      }
      const warmBoards = [...basinBoards.values()].filter((b) => b.warm);
      if (basinBoards.size) {
        resliceLog.push(
          `X50.1 board consult: ${warmBoards.length} warm / ${basinBoards.size - warmBoards.length} cold — ` +
          [...basinBoards.values()].map((b) => b.warm
            ? `${b.basin_key} WARM (${b.counters.members} members, ${b.counters.positioned} positioned, ${b.counters.sized} sized, ${b.counters.with_contacts} with contacts; newest fix ${((b.layers.positions.age_ms ?? 0) / 3600_000).toFixed(1)} h, ${b.layers.positions.fresh_within_sla}/${b.layers.positions.positioned} inside the ${POSITION_SLA_MS / 3600_000} h SLA)`
            : `${b.basin_key} COLD (${b.cold_reason})`).join("; "),
        );
      }
      {
        // ── step 1: FRESH VENDOR DISCOVERY, inline ──────────────────────────
        // The same engine the worker runs (tiles, cursor, sweep_log, stub +
        // position writes), called directly — a smaller slice than the
        // worker's 200 because this invocation must also resolve and price.
        // circleTiles spirals outward from the load port, so the inline slice
        // is exactly the near zone that decides the laycan.
        if (phase === "start") {
        try {
          const provider = await defaultProvider();
          const sweepRes = await runCommissionedSweep(db, provider, {
            id: co.id as string, tenant_id, load_port: co.load_port as string,
            laycan_from: co.laycan_from as string,
            // X55.5: the entry-synthesized cancelling threads into the
            // commission — a spot order's sweep budgets against the SAME
            // window the entry geometry just stood up (else the sweep's own
            // ensures see a null cancelling and no-op).
            laycan_to: ((co.laycan_to as string | null) ?? entryCancelling) as string,
            terms: co.terms, sweep_log: co.sweep_log, reach_radius_nm: co.reach_radius_nm as number,
            reach_inputs: (co as Record<string, unknown>).reach_inputs ?? null,
            reach_basins: (co as Record<string, unknown>).reach_basins ?? null, // X49.2: the commission rides the basin set
            status: "active",
          } as never, { kind: "lane-inline", maxTiles: LANE_INLINE_TILES, budgetMs: 90_000,
            // X50.1: warm basins ride their standing boards — the commission
            // tiles only the cold water (zero vendor buys for warm basins)
            warmBasins: warmBoards.map((b) => b.basin_key) });
          resliceLog.push(`S1 fresh discovery (X44.5a): ${sweepRes.swept.length} tile(s) bought THIS RUN (${sweepRes.discovered} vessel(s) surfaced), coverage now ${sweepRes.coverage_pct}%${sweepRes.remaining > 0 ? ` — ${sweepRes.remaining} tile(s) remain for the chain` : " — the circle is fully tiled"}${warmBoards.length ? `; ${warmBoards.length} warm basin(s) rode the board and were never tiled (X50.1)` : ""}; the vendor discovers, the database resolves`);
          if (sweepRes.stats.errors.length) resliceLog.push(...sweepRes.stats.errors.slice(0, 3).map((e) => `S1 sweep: ${e}`));
          co.sweep_log = [...(Array.isArray(co.sweep_log) ? (co.sweep_log as unknown[]) : []), { coverage_pct: sweepRes.coverage_pct, tiles: sweepRes.swept }];
          stamp(`S1 fresh vendor sweep done (${sweepRes.swept.length} tiles, ${sweepRes.discovered} vessels)`);
        } catch (e) {
          resliceLog.push(`S1 fresh discovery FAILED (${(e as Error).message.slice(0, 120)}) — composing from stored positions, and saying so (X44.5a: a degraded open is named, never silent)`);
        }
        // phase start ENDS here — discovery bought, the enrich phase gets its
        // own invocation. The board is not composed in this invocation at all.
        // X55.4: no self-dispatch — the resolution loop reads `next` off this
        // response and calls the lane again with exactly those args.
        return { status: 202, body: {
          status: "in_progress", phase_completed: "start",
          next_phase: "enrich",
          next: { phase: "enrich", depth: 0, lane_slice: 0 },
          notes: resliceLog,
          detail: "fresh discovery bought (X44.5a); the caller drives the phases now (X55.4 — the chain relay is retired): call again with `next` — enrich drains statics/the pro-poll/the dark-hull relight/the route prefetch in slices, then price composes and persists the board to matching_runs",
        } };
        }

        // ── step 2 begins: the circle read now RESOLVES what step 1 wrote ───
        const since = new Date(Date.now() - 96 * 3600_000).toISOString();
        // THE CIRCLE READ, filtered in SQL and PAGED.
        //
        // This asked for `.limit(5000)` with no ordering and no geographic
        // predicate, then filtered in memory. PostgREST caps a response at
        // 1,000 rows, so it received an ARBITRARY 1,000 of ~16,000 recent
        // positions — and because a hull carries ~7 positions in the window,
        // that sample covered a couple of hundred hulls. Measured live on
        // 2026-08-09: 2,438 hulls sat inside the Orlivka circle and the lane
        // saw TWO. Every board came back empty and the run reported it as a
        // thin market rather than a truncated read.
        //
        // The box is the SQL predicate (a superset of the circle); the exact
        // great-circle test still runs per row below. Fourth instance of the
        // single-request row cap in this codebase — page it, always.
        // X49.2: ONE BOX PER CAPTURE CIRCLE — the basin union when the order
        // carries the isochrone, else the single legacy radial box. The box
        // stays the SQL predicate (a superset of its circle); the exact
        // great-circle membership test runs per row below (inCaptureSet).
        const captureBoxes = captureCircles.map((c) => circleToBox(c.lat, c.lon, c.radius_nm));
        // X50.1: the box SCAN runs over COLD circles only — a basin whose
        // standing board is warm is never re-scanned here; the book's rows
        // join posRows below and answer to the SAME capture-union test and
        // the SAME latest-per-hull merge. A cold basin (or the legacy
        // radial circle) rides the box read exactly as today — named.
        const coldCircles = captureCircles
          .map((c, i) => ({ c, box: captureBoxes[i] }))
          .filter(({ c }) => {
            const b = c.basin != null ? basinBoards.get(c.basin) : undefined;
            return !(b != null && b.warm);
          });
        if (coldCircles.length < captureCircles.length) {
          resliceLog.push(`X50.1: ${captureCircles.length - coldCircles.length} warm basin circle(s) skip the box scan — their boards' rows ride directly; the box read carries ${coldCircles.length} cold circle(s) (${coldCircles.map(({ c }) => c.basin ?? "legacy radial").join(", ") || "none — every capture basin is warm"})`);
        }
        // ONE call, deduped in SQL (0099). The paged read fixed the truncation
        // but shipped 20,740 rows over 21 round-trips to do it, and that pushed
        // the run past the 300 s platform ceiling — the 14:20 run claimed its
        // intent and wrote NO row, the same silent-timeout signature that
        // killed resolve/anonymize. Only the latest fix per hull is ever used,
        // so the distinct-on belongs in Postgres where it costs nothing.
        // .range() on the RPC call, because PostgREST caps RPC responses at
        // 1,000 rows exactly like table reads — the FIFTH instance of this
        // cap, and it was hiding INSIDE the fix for the fourth: the function's
        // own p_limit 20000 never mattered, the transport truncated at 1,000
        // and the run logged "circle read: 1000 hull(s)" as though that were
        // a fact about the sea. Round numbers at known caps are a tell.
        // PAGED — the SIXTH row-cap instance, one level deeper than the last:
        // Supabase's server-side max_rows (default 1,000) clamps EVERY
        // response, .range() included, so "one big range" still received
        // exactly 1,000 rows and the board was built from 918 of 11,028 fresh
        // hulls — which is precisely where the coasters went. Range OFFSETS
        // work; page in 1,000-row windows until a short page. The function's
        // ORDER BY imo makes the pagination deterministic.
        const posRows: Record<string, unknown>[] = [];
        // Golden-QA loop 2 (2026-08-12): the 96 h window starved hulls that
        // simply stopped broadcasting at anchor — NEW VICTORY's newest fix
        // was 7 days old and she vanished from the board the manual run
        // ranked #1. Discovery is not judgment: the read window is 14 DAYS,
        // and the fix's AGE rides the row (fresh ≤96 h normal; older flagged
        // and priced with the caveat; the ais verifier re-polls her fresh for
        // the next run — X42.35d's fire-from-the-run). Judgments still cite
        // fix freshness; invisibility was never a freshness policy.
        const P_SINCE = new Date(Date.now() - CIRCLE_READ_WINDOW_H * 3600_000).toISOString();
        // X46.1(g): the 20,000 loop bound reported "exactly 20,000 hulls"
        // twice — a round number at a known cap is a tell. Page until a SHORT
        // PAGE, with a bound the sea can't plausibly reach; hitting the bound
        // is a loud truncation, never a quiet fact about the sea.
        const CIRCLE_READ_HARD_CAP = 100_000;
        for (const { box } of coldCircles) { // X50.1: warm basins never pay the scan — their boards ride below
        for (let from = 0; from < CIRCLE_READ_HARD_CAP; from += 1_000) {
          const { data: pageData, error: posErr } = await db.rpc("circle_positions", {
            p_since: P_SINCE,
            p_lat_min: box.latMin, p_lat_max: box.latMax,
            p_lon_min: box.lonMin, p_lon_max: box.lonMax,
            p_limit: 20000,
          }).range(from, from + 999);
          if (posErr) throw new Error(`circle read (page ${from / 1000}): ${posErr.message}`);
          const page = (pageData ?? []) as Record<string, unknown>[];
          posRows.push(...page);
          if (page.length < 1_000) break;
          if (from + 1_000 >= CIRCLE_READ_HARD_CAP) {
            resliceLog.push(`circle read TRUNCATED at the ${CIRCLE_READ_HARD_CAP.toLocaleString()}-row hard cap — the bound moved, the sea outgrew it anyway; named, never silent (X46.1g)`);
          }
        }
        }
        resliceLog.push(coldCircles.length === 0 && warmBoards.length > 0
          ? `circle read: ZERO box scans — every capture basin is WARM and rides its standing board (X50.1); the merge below consumes the boards' rows over the ${CIRCLE_READ_WINDOW_H / 24} d window`
          : `circle read: ${posRows.length} hull(s) with a fix in ${coldCircles.length > 1 ? `the ${coldCircles.length} capture boxes (the X49.2 basin union${warmBoards.length ? ` — cold circles only; ${warmBoards.length} warm basin(s) ride the board, X50.1` : ""})` : "the box"} over ${CIRCLE_READ_WINDOW_H / 24} d (latest-per-hull in SQL, paged past the server row cap; fix ages ride the rows, fresh ≤96 h)`);
        // X50.1: THE WARM BOARDS RIDE — the book's positioned members, inside
        // this order's capture set, in the circle_positions row shape. They
        // join posRows BEFORE the merge so the one merge path (capture-union
        // test + latest-per-hull) judges box rows and board rows identically —
        // the golden-recall discipline is structural: the board serves the
        // same hulls the circle read would, through the same code.
        for (const board of warmBoards) {
          const rows = boardCaptureRows(board, captureCircles);
          posRows.push(...rows);
          resliceLog.push(`X50.1: ${board.basin_key} rides its WARM board — ${rows.length} of ${board.counters.positioned} positioned member(s) inside this order's capture set join the assembly (zero box scans, zero sweep buys for the basin); staleness paid: newest fix ${((board.layers.positions.age_ms ?? 0) / 3600_000).toFixed(1)} h, ${board.layers.positions.fresh_within_sla}/${board.layers.positions.positioned} member fix(es) inside the ${POSITION_SLA_MS / 3600_000} h SLA`);
        }
        for (const p of posRows) {
          const imo = p.imo as number | null;
          if (imo == null || p.lat == null || p.lon == null) continue;
          // X49.2: the capture UNION — any basin circle admits her; cross-box
          // duplicates die at the latest-per-hull merge just below
          if (!inCaptureSet(captureCircles, p.lat as number, p.lon as number)) continue;
          const prev = sweptPos.get(imo);
          if (prev && String(p.observed_at) <= prev.observed_at) continue; // latest per hull
          sweptPos.set(imo, {
            lat: p.lat as number, lon: p.lon as number,
            draught_m: (p.draught_m as number | null) ?? null,
            destination_text: (p.destination_text as string | null) ?? null,
            observed_at: String(p.observed_at),
          });
          vendorRows.set(imo, {
            imo, name: null, deadweight: null, year_built: null,
            country_iso: null, type: null, type_specific: null,
          } as never);
        }
        stamp(`circle RPC + in-radius filter done (${sweptPos.size} hulls)`);
        // the chain finishes what the inline slice could not buy — dispatched
        // untethered (the 5 s timeout IS the confirmation)
        const sweepLog = Array.isArray(co.sweep_log) ? (co.sweep_log as { coverage_pct?: number }[]) : [];
        const coverage = sweepLog.length ? Math.max(...sweepLog.map((e) => e.coverage_pct ?? 0)) : 0;
        if (coverage < 100) {
          const origin = process.env.APP_ORIGIN ?? args.origin;
          try {
            await fetch(`${origin}/api/workers/ais-sweep`, {
              method: "POST",
              headers: { "content-type": "application/json", "x-ingest-secret": secret },
              body: JSON.stringify({ order_id: co.id, kind: coverage > 0 ? "chain" : "register" }),
              signal: AbortSignal.timeout(5_000),
            });
          } catch { /* a timeout IS the dispatch confirmation */ }
          circleNote = `coverage ${coverage}% after this run's fresh slice — the chain continues the circle; the board reflects fresh-first discovery with the stored tail LABELLED (X44.5a)`;
        } else {
          circleNote = `circle fully tiled (coverage 100%) — ${sweptPos.size} hulls in-radius, discovery vendor-first (X44.5a)`;
        }
        resliceLog.push(circleNote);
      }

      // ---- X42.33(d) DESTINATION CAPTURE (price phase only — it feeds the
      // pool; the enrich phase owns the vendor spend — statics, the dest
      // batch, and the golden-QA loop 2 cohort pro-poll)
      // ---- the behavioural evaluation existed
      // (X40.4 inbound_laden) but DISCOVERY only ever saw in-circle hulls. A
      // swept hull — this order's tiles, another order's, the standing basins' —
      // whose DESTINATION resolves inside this order's reachability circle joins
      // the pool with provenance dest_capture. The cross-index runs on recent
      // AIS-discovered positions; a hull the dwt sweep already has is never
      // doubled.
      let destCaptured = 0;
      const capturedPos = new Map<number, { lat: number; lon: number; draught_m: number | null; destination_text: string; dest_port_code: string; observed_at: string }>();
      if (phase === "price") {
        const since = new Date(Date.now() - 72 * 3600_000).toISOString();
        const { data: posRows, error: posErr } = await db
          .from("vessel_positions")
          .select("imo, lat, lon, draught_m, destination_text, observed_at")
          .not("destination_text", "is", null)
          .gte("observed_at", since)
          .limit(2000);
        if (posErr) {
          resliceLog.push(`dest-capture read failed: ${posErr.message} — the cross-index did not run (named)`);
        } else {
          // X49.2: "bound INTO the circle" = into ANY capture circle (the
          // basin union when the isochrone rides, the one legacy radial
          // circle otherwise) — inCaptureSet, never a bare radius
          //
          // The rows first, THEN the geography. This loop used to await
          // resolvePlace (and often portCoordsAny after it) once per position
          // row, in sequence: up to 2,000 rows × 1-2 DB round-trips, strictly
          // serial. Measured on the live Orlivka order it was ~175 s of a 300 s
          // invocation — the single reason the lane could not finish, and it
          // survived three loops of me suspecting the stages after it.
          //
          // Destination texts are PORT NAMES, so they repeat hard across hulls:
          // the distinct set is a small fraction of the rows. Resolve each
          // distinct text ONCE, concurrently, then walk the rows against the memo.
          const rows = (posRows ?? []).filter((p) => {
            const imo = p.imo as number | null;
            return imo != null && !vendorRows.has(imo) && p.lat != null && p.lon != null;
          });
          const distinctDests = [...new Set(rows.map((p) => String(p.destination_text)))];
          const destGeoByText = new Map<string, { code: string; lat: number; lon: number } | null>();
          let modelCaptures = 0;
          const classSkips: string[] = [];
          // golden-QA loop 3: texts that resolve NOWHERE (not the gazetteer,
          // no dest_resolutions row) are the enrich phase's X46.3 batch input
          // that never reached it (the X47.D.33a phase-order inversion — 143
          // hulls, 4 goldens, run 4a4f32ac). Collected here, persisted below.
          const destResidue: string[] = [];
          await pool(distinctDests, 12, async (text) => {
            try {
              const deep = await resolvePlace(db, text);
              let code = deep.code, lat = deep.lat, lon = deep.lon, viaModel = false;
              if (!code) {
                // X46.3: the enrich phase's cached model verdict, read-only.
                // A discharge_or_loading code is a real binding into the
                // circle; a bunkering/waypoint call is LOOKED THROUGH (her
                // voyage end lies beyond — invisible), an open marker is not
                // a port at all — none of them is a capture.
                const cls = await cachedDestResolution(db, text);
                if (cls?.code && cls.purpose === "discharge_or_loading") {
                  code = cls.code; lat = cls.lat; lon = cls.lon; viaModel = true;
                } else if (cls) {
                  classSkips.push(`"${text}" → ${cls.purpose}${cls.reason ? ` (${cls.reason})` : ""} — not a voyage end, never a capture (X46.3)`);
                  destGeoByText.set(text, null); return;
                }
              }
              if (!code) {
                // the RESIDUE: exhausted the deterministic waterfall AND no
                // verdict was ever bought — queue it for the enrich phase's
                // model batch (dest_resolve_queue, 0117). Ranges and open
                // markers are not ports by doctrine — they never queue.
                if (queueableDestResidue(text)) destResidue.push(text);
                destGeoByText.set(text, null); return;
              }
              const geo = lat != null && lon != null
                ? { lat, lon }
                : await portCoordsAny(db, code);
              destGeoByText.set(text, geo ? { code, lat: geo.lat, lon: geo.lon } : null);
              if (viaModel && geo) modelCaptures++;
            } catch {
              destGeoByText.set(text, null); // one bad destination never takes the cross-index down
            }
          });
          resliceLog.push(`dest-capture: ${rows.length} recent fix(es) carried ${distinctDests.length} distinct destination(s) — resolved once each, concurrently (X42.33d)`);
          if (modelCaptures) resliceLog.push(`dest-capture: ${modelCaptures} distinct text(s) resolved via the cached model classification (X46.3 — gazetteer-verified, bought in the enrich phase)`);
          if (classSkips.length) resliceLog.push(`dest-capture skips (X46.3): ${classSkips.slice(0, 3).join(" · ")}${classSkips.length > 3 ? ` · +${classSkips.length - 3} more` : ""}`);
          for (const p of rows) {
            const imo = p.imo as number;
            if (capturedPos.has(imo)) continue;
            const resolved = destGeoByText.get(String(p.destination_text));
            if (!resolved) continue;
            const deep = { code: resolved.code };
            const destGeo = { lat: resolved.lat, lon: resolved.lon };
            if (!inCaptureSet(captureCircles, destGeo.lat, destGeo.lon)) continue;
            capturedPos.set(imo, {
              lat: p.lat as number, lon: p.lon as number,
              draught_m: (p.draught_m as number | null) ?? null,
              destination_text: String(p.destination_text), dest_port_code: deep.code,
              observed_at: String(p.observed_at),
            });
            vendorRows.set(imo, {
              imo, name: null, deadweight: null, year_built: null,
              country_iso: null, type: null, type_specific: null,
            } as never);
            destCaptured++;
          }
          if (destCaptured) resliceLog.push(`dest-capture: ${destCaptured} swept hull(s) bound INTO this order's circle joined the pool (X42.33d)`);
          // golden-QA loop 3: the residue LOOPS BACK to enrich. Upserted on
          // (tenant_id, normalized_text) — first_seen_at survives the repeat
          // sighting, so the hand-off is idempotent across runs. A dry run
          // persists nothing; a missing 0117 table is named, never fatal.
          if (destResidue.length && persist) {
            const queueRows = [...new Set(destResidue.map(normalizeDestText).filter(Boolean))]
              .map((t) => ({ tenant_id, normalized_text: t }));
            let queued = 0;
            for (let i = 0; i < queueRows.length; i += 200) {
              const { error: qErr } = await db
                .from("dest_resolve_queue")
                .upsert(queueRows.slice(i, i + 200), { onConflict: "tenant_id,normalized_text", ignoreDuplicates: true });
              if (qErr) {
                resliceLog.push(`dest-residue queue write failed: ${qErr.message.slice(0, 100)} — the residue is NOT carried to the enrich phase this run (named; apply 0117)`);
                queued = -1;
                break;
              }
              queued += queueRows.slice(i, i + 200).length;
            }
            if (queued > 0) resliceLog.push(`dest-capture residue: ${queued} text(s) resolve NOWHERE (not artifact, not gazetteer, no cached verdict) — queued for the enrich phase's X46.3 model batch (dest_resolve_queue, golden-QA loop 3)`);
          }
        }
      }

      stamp("sweep + circle read done");
      // ---- registry particulars (built year, summer draft, class) for the swept fleet
      const imos = [...vendorRows.keys()];
      const registryByImo = new Map<number, { name: string; dwt: number | null; built_year: number | null; summer_draft_m: number | null; vessel_class: string | null; type_text: string | null; type_specific: string | null }>();
      for (let i = 0; i < imos.length; i += 200) {
        const { data: vs } = await db.from("vessels").select("imo, name, dwt, built_year, summer_draft_m, vessel_class, type_text, type_specific").in("imo", imos.slice(i, i + 200));
        for (const v of vs ?? []) registryByImo.set(v.imo as number, v as never);
      }

      // X46.1(a): THE TYPE GATE — a hull the registry tags as provably NOT
      // dry cargo (cruise, offshore, tanker…) is dropped before any statics
      // spend and never reaches S3. Unknown/untagged hulls keep coverage
      // (the boundary errs toward keeping; the vendor param stays rejected).
      const typeGated: string[] = [];
      for (const imo of imos) {
        const reg = registryByImo.get(imo);
        if (!reg) continue; // untagged (no registry row) — kept, the boundary errs toward coverage
        if (!keepsForDryCargo({ typeText: reg.type_text, typeSpecific: reg.type_specific })) {
          typeGated.push(`${reg.name ?? `IMO ${imo}`} (${reg.type_specific ?? reg.type_text ?? "tagged non-dry"})`);
          vendorRows.delete(imo);
          sweptPos.delete(imo);
        }
      }
      if (typeGated.length) resliceLog.push(`type gate: ${typeGated.length} non-dry-cargo hull(s) dropped before any spend (X46.1a) — ${typeGated.slice(0, 5).join(", ")}${typeGated.length > 5 ? " …" : ""}`);
      const typeGatedImos = new Set(vendorRows.keys()); // survivors after the gate (name kept for clarity below)

      stamp("registry particulars read");
      // ---- X42.33(b) STATICS-ON-SIGHT: a swept hull the registry can't size
      // gets vessel_info NOW (unlimited credits; the vendor pool is the only
      // ceiling) and the answer writes BACK — the 1,197 "unresolved" were
      // starvation, never ambiguity. A dry run fetches but never writes.
      let staticsNote: string | null = null;
      /** structured, not parsed back out of the note — the note-vs-arithmetic
       *  divergence bug already happened once today */
      let staticsDeferred = 0;
      {
        // ANY missing static, not just a missing dwt. X42.34(S2) widened the
        // trigger inside ensureStatics for exactly this reason — and this line
        // then re-narrowed it at the call site, so the widening never reached
        // production. A hull that HAS dwt but no summer_draft_m was never
        // asked, which is why 33 of 36 candidates on the first real Orlivka
        // board carried "the port draft gate did NOT run": not vendor gaps,
        // not starvation — they were never queried at all. ensureStatics owns
        // the precise trigger and the 0094 re-check marker; the caller's job is
        // only to skip rows that are already complete.
        const needRaw = imos.filter((i) => {
          if (!typeGatedImos.has(i)) return false; // X46.1(a): never BUY statics for a non-dry hull
          const r = registryByImo.get(i);
          return !r || r.dwt == null || r.summer_draft_m == null || r.built_year == null;
        });
        // ---- X44.6 STATICS PACING. Unbounded, this stage is a run-killer:
        // once the circle read stopped truncating, `need` went from ~500 hulls
        // to thousands, the stage ran past the 300 s ceiling, and the run died
        // having written NO board — which the desk cannot tell apart from a
        // thin market. So the spend is BUDGETED and PRIORITY-ORDERED.
        //
        // The ordering has to work without the very statics we are buying, so
        // it uses the two facts the sweep already gave us: her fix's draught
        // (a hull drawing deeper than the band's ceiling ever could is not our
        // ship) and her distance from the circle's centre (nearest first —
        // proximity is the cheapest proxy for a workable ballast leg).
        const draftCeiling = plausibleDraftCeilingM(band.max_dwt);
        const need = needRaw
          .map((imo) => {
            const pos = sweptPos.get(imo);
            const d = pos?.draught_m ?? null;
            const tooDeep = d != null && d > draftCeiling;
            const nm = pos?.lat != null && pos?.lon != null
              ? greatCircleNm([circleCenter.lat, circleCenter.lon], [pos.lat, pos.lon])
              : Number.POSITIVE_INFINITY;
            return { imo, tooDeep, nm };
          })
          .sort((a, b) => (a.tooDeep === b.tooDeep ? a.nm - b.nm : a.tooDeep ? 1 : -1))
          .map((x) => x.imo);
        // X44.13(b): PRICE NEVER TOUCHES THE VENDOR. Sizing is the enrich
        // phase's whole job; price composes from the registry as-is. The
        // 12:05 resurrection died at the 300 s kill INSIDE this stage — its 8
        // in-flight statics calls hung on vendor-pool waiters (which do not
        // honor the budget deadline — standing flag) while the resurrected
        // sweep chain held the same pool's slots. A price that buys statics
        // is a price that can hang; a price that composes always lands, and
        // the hulls still unsized are named, never silently absent.
        if (need.length && phase === "price") {
          staticsNote = `price composes with the registry as-is: ${need.length} hull(s) still unsized after the enrich chain (they fall to the unresolved list, named) — the vendor belongs to enrich (X44.13b)`;
        } else if (need.length) {
          const st = await ensureStatics(db, need, { persist, budgetMs: STATICS_BUDGET_MS });
          for (const [imo, s] of st.resolved) {
            const prev = registryByImo.get(imo);
            registryByImo.set(imo, {
              name: prev?.name ?? s.name ?? `IMO ${imo}`,
              dwt: prev?.dwt ?? s.dwt,
              built_year: prev?.built_year ?? s.builtYear,
              summer_draft_m: prev?.summer_draft_m ?? s.draughtMaxM,
              vessel_class: prev?.vessel_class ?? null,
              type_text: prev?.type_text ?? null, // X46.1(a): the merge must not drop the tag
              type_specific: prev?.type_specific ?? null,
            });
          }
          staticsDeferred = st.deferred;
          staticsNote = `statics-on-sight: ${need.length} hulls lacked statics → ${st.written} written back to the registry, ${st.vendor_miss} vendor misses, ${st.deferred} DEFERRED (budget ${Math.round(STATICS_BUDGET_MS / 1000)} s — never asked, re-queued next slice), ${st.errors.length} errors (X42.33b / X44.6, nearest-and-plausible first)`;
          resliceLog.push(...st.errors.slice(0, 5));
        }
      }

      stamp("statics stage done");
      // ---- X46.3 DEST-RESOLUTION (enrich phase ONLY — price never calls a
      // model or vendor, X44.13b): the distinct destination texts on recent
      // fixes run the fixed waterfall (artifact → range → open-marker →
      // gazetteer); ONLY the residue spends a model call — batched, schema-
      // forced, gazetteer-verified — and every verdict lands in the PERMANENT
      // dest_resolutions cache (bought once, ever). The price phase's
      // dest-capture and the behavioral lane read the cache; they never ask.
      if (phase === "enrich") {
        try {
          // golden-QA loop 3: drain the price phase's unresolved-destination
          // RESIDUE first (dest_resolve_queue, 0117) — the X47.D.33a phase-
          // order inversion: these texts exhausted every deterministic rung
          // AND the cache at price time and died discharge_port_unresolved
          // (143 hulls, 4 goldens on run 4a4f32ac) because this batch's drain
          // window never met them. Queued texts ride FIRST; a banked verdict
          // — INCLUDING a negative one — clears the row forever.
          let queueTexts: string[] = [];
          {
            const { data: qRows, error: qErr } = await db
              .from("dest_resolve_queue")
              .select("normalized_text")
              .eq("tenant_id", tenant_id)
              .order("first_seen_at", { ascending: true })
              .limit(200);
            if (qErr) {
              resliceLog.push(`dest_resolve_queue read failed: ${qErr.message.slice(0, 80)} — the residue loop-back is OFF this slice (named; apply 0117)`);
            } else {
              queueTexts = (qRows ?? []).map((r) => String((r as { normalized_text: string }).normalized_text));
            }
          }
          // X47.D.33(a): the window must match what price's free_at consumes
          // (the 14-day circle read) — the 72 h subset left 'ORDER'/
          // DARDANELLES/TRDAR/SKAW permanently uncached: the waterfall was
          // live and never met the hulls that needed it
          const since = new Date(Date.now() - CIRCLE_READ_WINDOW_H * 3600_000).toISOString();
          const { data: dRows, error: dErr } = await db
            .from("vessel_positions")
            .select("destination_text")
            .not("destination_text", "is", null)
            .gte("observed_at", since)
            .limit(2000);
          if (dErr) {
            resliceLog.push(`dest-resolution read failed: ${dErr.message} — the X46.3 classification pass did not run (named)`);
          } else {
            // the queue drains FIRST; a window text already queued is not doubled
            const queuedKeys = new Set(queueTexts);
            const windowTexts = [...new Set((dRows ?? []).map((r) => String(r.destination_text).trim()).filter(Boolean))];
            const distinct = [...queueTexts, ...windowTexts.filter((t) => !queuedKeys.has(normalizeDestText(t)))];
            const res = await resolveDestinations(db, distinct, { tenantId: tenant_id });
            resliceLog.push(res.summary);
            resliceLog.push(...res.notes.slice(0, 5));
            if (queueTexts.length) {
              // what banked (this slice's buys AND another tenant's) — the
              // clearing authority, per the 0117 contract
              const { data: bankedRows } = await db
                .from("dest_resolutions")
                .select("normalized_text")
                .in("normalized_text", queueTexts);
              const bankedKeys = new Set((bankedRows ?? []).map((r) => String((r as { normalized_text: string }).normalized_text)));
              const { cleared, asked } = destQueueDrainOutcome(queueTexts, res.byText, bankedKeys);
              if (cleared.length) {
                const { error: cErr } = await db.from("dest_resolve_queue").delete().eq("tenant_id", tenant_id).in("normalized_text", cleared);
                if (cErr) resliceLog.push(`dest_resolve_queue clear failed: ${cErr.message.slice(0, 80)} — answered texts re-drain next slice, as cache hits by then (named)`);
              }
              if (asked.length) {
                const { error: aErr } = await db.from("dest_resolve_queue").update({ asked_at: new Date().toISOString() }).eq("tenant_id", tenant_id).in("normalized_text", asked);
                if (aErr) resliceLog.push(`dest_resolve_queue asked_at stamp failed: ${aErr.message.slice(0, 80)} (named)`);
              }
              resliceLog.push(`dest-residue loop-back (golden-QA loop 3): ${queueTexts.length} queued text(s) drained through the X46.3 batch FIRST — ${cleared.length} answered and cleared (a banked verdict is never re-bought, a negative one included), ${asked.length} still unresolved (asked_at stamped; a transient model failure re-asks next slice)`);
            }
          }
        } catch (e) {
          resliceLog.push(`dest-resolution pass failed: ${(e as Error).message.slice(0, 120)} — the enrich chain continues; named, never fatal (X46.3)`);
        }
      }
      // ---- golden-QA loop 2 (run 15cb7eaf-a785-486f-b2d6-37fec3502aef):
      // PRO-POLL THE LANE COHORT (enrich phase ONLY — price never calls a
      // vendor, X44.13b). The run's unresolved ledger was all golden hulls
      // and all starvation: discharge_timing_unverifiable ×8 (a bare fix, no
      // vendor ETA, unroutable to the discharge) + no_destination_not_idle
      // ×5 (no draught, no status, no destination). The enrich chain buys
      // the pro-carried fields (draught/status/destination) for EXACTLY the
      // cohort price composes, so the fields exist before the board does.
      let proPollNote: string | null = null;
      let proPollDeferred = 0;
      // golden-QA loop 3 final (the dark-hull relight): the relight rides the
      // pro-poll window's REMAINDER — the SHARED budget, so the enrich slice's
      // wall-clock is exactly as built; a thin visible market (the defect's
      // own shape) leaves the window nearly whole
      let proPollSpentMs = 0;
      let relightNote: string | null = null;
      let relightDeferred = 0;
      let relightCohortSize = 0;
      let relightTop: string[] = [];
      // golden-QA loop-3 residual #1 / X49.4: the per-RUN answered-empty
      // exclusion rides the `next` call spec exactly like the depth cursor — a
      // hull asked THIS run whose answer landed without draught/destination
      // is never re-asked this run (a LATER run may: the answer can change)
      const answeredEmptyPrior = new Set(args.answered_empty ?? []);
      let answeredEmptyUnion: number[] | null = answeredEmptyPrior.size ? [...answeredEmptyPrior] : null;
      if (phase === "enrich") {
        if (!persist) {
          // a dry run never mutates the position layer (the statics doctrine)
          proPollNote = "pro-poll skipped on a dry run (persist=false) — the cohort is never priced against the vendor and nothing is written (golden-QA loop 2)";
          resliceLog.push(proPollNote);
        } else try {
          // one cheap read, never the full pool build: the own-book imos —
          // heard rows are already heard, the poll skips them
          const { data: ownRows } = await db
            .from("open_tonnage_current")
            .select("imo")
            .eq("tenant_id", tenant_id)
            .not("imo", "is", null)
            .limit(500);
          const ownBookImos = new Set((ownRows ?? []).map((r) => r.imo as number).filter((i): i is number => i != null));
          const cohort = selectProPollCohort(sweptPos, registryByImo, {
            center: circleCenter,
            bandMinDwt: band.min_dwt,
            edgeCeilingDwt: band.part_loader_max_dwt ?? band.max_dwt,
            skipImos: ownBookImos,
          });
          const { ask, excluded: answeredEmptyExcluded } = proPollAskSet(cohort, answeredEmptyPrior);
          if (ask.length === 0) {
            proPollNote = answeredEmptyExcluded.length
              ? `pro-poll: the ${cohort.length}-hull lane cohort's remaining missing-fields hulls are ALL answered_empty this run (${answeredEmptyExcluded.length} excluded — asked earlier, the answer carried no draught/destination; loop-3 residual #1 / X49.4) — no vendor spend this slice; a LATER run may re-ask, the vendor's answer can change`
              : `pro-poll: the ${cohort.length}-hull lane cohort's latest stored fixes already carry draught + destination — no vendor spend this slice (golden-QA loop 2)`;
            resliceLog.push(proPollNote);
          } else {
            const newlyEmpty: number[] = [];
            const aisProvider = await defaultProvider();
            const pp = await proPollBudgeted(ask, {
              budgetMs: PRO_POLL_BUDGET_MS,
              poll: async (imos) => {
                // THE worker path — runAisBatch polls exactly this fleet at
                // pro tier and writes through the SAME vessel_positions
                // upsert the ais worker uses (the vendor's own observed_at
                // freshness stamps, conditional draught/destination — never
                // an erase). A hull answered WITH the fields leaves the next
                // slice's ask set through her stored fix; one answered
                // WITHOUT them leaves it through the answered_empty set.
                const st = await runAisBatch(aisProvider, imos.length, { imos, pro: true });
                if (st.answered_empty_imos?.length) newlyEmpty.push(...st.answered_empty_imos);
                return { fixes: st.fixes, errors: st.errors, not_configured: st.not_configured, answered_empty: st.answered_empty_imos };
              },
            });
            proPollSpentMs = pp.spentMs; // the relight's shared-window remainder reads this
            answeredEmptyUnion = [...new Set([...answeredEmptyPrior, ...newlyEmpty])];
            // a dead vendor layer is NOT a backlog: budget deferrals re-queue
            // (the next slice buys them on a fresh invocation), but an
            // unconfigured provider answers nothing no matter how often the
            // slice is re-called
            proPollDeferred = pp.not_configured ? 0 : pp.deferred;
            proPollNote =
              `pro-poll: ${cohort.length} lane-cohort hulls (band survivors, positioned, swept — the lane cohort's own set), ${ask.length} missing draught/destination nearest-first` +
              (answeredEmptyExcluded.length
                ? ` (${answeredEmptyExcluded.length} answered_empty EXCLUDED — asked earlier this run, the answer carried no draught/destination; the loop-3 stall fix, X49.4)`
                : "") +
              ` → ${pp.asked} asked (pro tier, ${pp.chunks}× ${PRO_POLL_CHUNK}-imo slices through the ais worker's batch, ${Math.round(pp.spentMs / 1000)} s of the ${Math.round(PRO_POLL_BUDGET_MS / 1000)} s budget spent), ${pp.answered} answered` +
              (pp.answered_empty
                ? `, ${pp.answered_empty} answered_empty this slice (${answeredEmptyUnion.length} this run — excluded from the remaining slices, never silently re-asked; a later run may re-ask)`
                : "") +
              `, ` +
              (pp.not_configured
                ? `${pp.deferred} unasked — AIS provider NOT CONFIGURED: no re-queue (a dead vendor layer answers nothing), the cohort composes from stored fixes, named, never hidden`
                : `${pp.deferred} DEFERRED (budget ${Math.round(PRO_POLL_BUDGET_MS / 1000)} s — never asked, re-queued next slice)` +
                  `${pp.deferredNames.length ? ` — deferred named (first ${pp.deferredNames.length}): ${pp.deferredNames.join(", ")}${pp.deferred > pp.deferredNames.length ? " …" : ""}` : ""}`) +
              ` (golden-QA loop 2)`;
            resliceLog.push(proPollNote);
            resliceLog.push(...pp.errors.slice(0, 5));
          }
        } catch (e) {
          resliceLog.push(`pro-poll pass failed: ${(e as Error).message.slice(0, 120)} — the enrich chain continues; named, never fatal (golden-QA loop 2)`);
        }
      }
      // ---- golden-QA loop 3, FINAL (run b2a70106, order 2495ce57, Novo→
      // Bizerte, 2026-08-25): THE DARK-HULL RELIGHT. 35 of 37 missing golden
      // hulls were NOWHERE in the run — their newest fixes 20+ days old,
      // outside the circle read's 14 d window, and the blindness CIRCULAR
      // (never a candidate → never re-polled by the ais verifier → dark
      // forever). Discovery is not judgment, applied to staleness: a dark
      // hull is not dropped, she is RE-ILLUMINATED. The cohort is
      // registry-known ONLY (never invent a hull): last known fix in-capture
      // regardless of age but older than the window, PLUS registry-known
      // in-band hulls with no position row at all. The poll rides the SAME
      // pro-poll machinery (runAisBatch at pro tier, the worker's own
      // vessel_positions write path) on the pro-poll window's REMAINDER — the
      // shared budget leaves the slice's wall-clock exactly as built, and a
      // THIN visible market (the defect's own shape) leaves the window
      // nearly whole. Deferrals are named and re-queued through the chain's
      // `next` (the cohort is re-derived every slice — an unasked dark hull
      // is still dark, still in-capture, so she re-enters); a vendor-dark
      // hull (no current transmission) is a NAMED miss, counted into the
      // answered_empty union, never re-asked this run. THE SLIDE RULE: a
      // relit hull stays OUT of THIS board — sweptPos is never touched here;
      // her fix lands fresh for the NEXT run's circle read, never faked into
      // the current compose.
      if (phase === "enrich") {
        if (!persist) {
          // a dry run never mutates the position layer (the statics doctrine)
          relightNote = "relight skipped on a dry run (persist=false) — the dark cohort is never priced against the vendor and nothing is written (golden-QA loop 3)";
          resliceLog.push(relightNote);
        } else if (captureCircles.length === 0) {
          // no circle is ever invented (X55.5) — and no stale box is read against one
          relightNote = "relight: capture is EMPTY this run (nothing stated, nothing synthesized — X49.3) — no stale-fix read, no cohort; a dark hull is re-illuminated against a circle that exists (named)";
          resliceLog.push(relightNote);
        } else try {
          // one cheap read, never the full pool build: the own-book imos —
          // heard rows are already heard, the poll skips them (the pro-poll's
          // own skip)
          const { data: ownRows } = await db
            .from("open_tonnage_current")
            .select("imo")
            .eq("tenant_id", tenant_id)
            .not("imo", "is", null)
            .limit(500);
          const ownBookImos = new Set((ownRows ?? []).map((r) => r.imo as number).filter((i): i is number => i != null));
          // THE STALE-FIX READ: in-box history OLDER than the circle window,
          // newest-first, first row per hull wins (her newest stale fix).
          // Every capture box rides — cold AND warm: a warm basin board's
          // positions layer is window-bounded too (X50.1), it tells the run
          // nothing about a hull that went dark 20 days ago. Paged past the
          // server row cap; the hard cap is a loud truncation, never a quiet
          // fact about the sea (X46.1g).
          const staleBefore = new Date(Date.now() - CIRCLE_READ_WINDOW_H * 3600_000).toISOString();
          const staleFixes = new Map<number, { lat: number; lon: number; observed_at: string }>();
          const STALE_READ_HARD_CAP = 20_000;
          for (const c of captureCircles) {
            const box = circleToBox(c.lat, c.lon, c.radius_nm);
            for (let from = 0; from < STALE_READ_HARD_CAP; from += 1_000) {
              const { data: sRows, error: sErr } = await db
                .from("vessel_positions")
                .select("imo, lat, lon, observed_at")
                .gte("lat", box.latMin).lte("lat", box.latMax)
                .gte("lon", box.lonMin).lte("lon", box.lonMax)
                .lt("observed_at", staleBefore)
                .order("observed_at", { ascending: false })
                .range(from, from + 999);
              if (sErr) throw new Error(`relight stale-fix read (${c.basin ?? "legacy radial"}, page ${from / 1000}): ${sErr.message}`);
              const page = (sRows ?? []) as Record<string, unknown>[];
              for (const p of page) {
                const imo = p.imo as number | null;
                if (imo == null || p.lat == null || p.lon == null) continue;
                if (staleFixes.has(imo)) continue; // newest-first — the first row per hull is her newest stale fix
                staleFixes.set(imo, { lat: p.lat as number, lon: p.lon as number, observed_at: String(p.observed_at) });
              }
              if (page.length < 1_000) break;
              if (from + 1_000 >= STALE_READ_HARD_CAP) {
                resliceLog.push(`relight stale-fix read TRUNCATED at the ${STALE_READ_HARD_CAP.toLocaleString()}-row hard cap (${c.basin ?? "legacy radial"}) — named, never a quiet fact about the sea (X46.1g)`);
              }
            }
          }
          // THE REGISTRY, the cohort's ONLY universe (never invent a hull):
          // the stale hulls' own rows, PLUS the in-band fleet — the
          // never-positioned branch's universe (dwt is the only signal a
          // positionless hull carries; the band-fit priority key rides it)
          const registry = new Map<number, { name: string | null; dwt: number | null }>();
          const staleImos = [...staleFixes.keys()];
          for (let i = 0; i < staleImos.length; i += 200) {
            const { data: vs } = await db.from("vessels").select("imo, name, dwt").in("imo", staleImos.slice(i, i + 200));
            for (const v of vs ?? []) registry.set(v.imo as number, { name: (v.name as string | null) ?? null, dwt: (v.dwt as number | null) ?? null });
          }
          const relightEdgeCeiling = band.part_loader_max_dwt ?? band.max_dwt;
          const REGISTRY_READ_HARD_CAP = 10_000;
          for (let from = 0; from < REGISTRY_READ_HARD_CAP; from += 1_000) {
            const { data: vs, error: vErr } = await db
              .from("vessels")
              .select("imo, name, dwt")
              .gte("dwt", band.min_dwt).lte("dwt", relightEdgeCeiling)
              .order("imo", { ascending: true })
              .range(from, from + 999);
            if (vErr) {
              resliceLog.push(`relight registry read failed: ${vErr.message.slice(0, 80)} — the never-positioned branch is OFF this slice (named)`);
              break;
            }
            for (const v of vs ?? []) {
              if (registry.has(v.imo as number)) continue;
              registry.set(v.imo as number, { name: (v.name as string | null) ?? null, dwt: (v.dwt as number | null) ?? null });
            }
            if ((vs ?? []).length < 1_000) break;
            if (from + 1_000 >= REGISTRY_READ_HARD_CAP) {
              resliceLog.push(`relight registry read TRUNCATED at the ${REGISTRY_READ_HARD_CAP.toLocaleString()}-row hard cap — named, never a quiet truncation (X46.1g)`);
            }
          }
          const cohort = selectRelightCohort(staleFixes, registry, {
            center: circleCenter,
            circles: captureCircles,
            bandMinDwt: band.min_dwt,
            edgeCeilingDwt: relightEdgeCeiling,
            liveImos: new Set(sweptPos.keys()),
            skipImos: ownBookImos,
          });
          relightCohortSize = cohort.length;
          relightTop = cohort.map((c) => c.name).slice(0, 40);
          // the vendor-dark exclusion rides the SAME chain set as the
          // pro-poll's answered_empty (a no-transmission answer IS the empty
          // answer) — never re-asked this run, a later run may re-ask
          const { ask, excluded: vendorDarkExcluded } = relightAskSet(cohort, answeredEmptyPrior);
          if (ask.length === 0) {
            relightNote = cohort.length === 0
              ? `relight: no dark hulls — every in-capture registry-known hull carries a fix inside the ${CIRCLE_READ_WINDOW_H / 24} d window (the circular blindness has nothing to heal this slice; golden-QA loop 3)`
              : `relight: the ${cohort.length}-hull dark cohort is ALL vendor-dark-excluded this run (${vendorDarkExcluded.length} — no transmission when asked earlier; the answered_empty doctrine) — no vendor spend this slice; a LATER run may re-ask, she may have come back on`;
            resliceLog.push(relightNote);
          } else {
            const newlyDark: number[] = [];
            const aisProvider = await defaultProvider();
            // the SHARED window: the pro-poll's 60 s minus what it spent — a
            // thin visible market (the defect's shape) leaves it nearly whole
            const relightBudgetMs = Math.max(0, PRO_POLL_BUDGET_MS - proPollSpentMs);
            const rl = await proPollBudgeted(ask, {
              budgetMs: relightBudgetMs,
              poll: async (imos) => {
                // THE worker path — runAisBatch polls exactly this fleet at
                // pro tier and writes through the SAME vessel_positions
                // upsert the ais worker uses (the vendor's own observed_at
                // freshness stamps — the NEXT run's circle read sees her).
                // The answer's shape decides the miss: a fix BACK (any fields)
                // relights her; NO fix back is the vendor-dark miss — no
                // current transmission — named, counted into the run's
                // answered_empty union, never re-asked this chain.
                const st = await runAisBatch(aisProvider, imos.length, { imos, pro: true });
                if (st.not_configured) return { fixes: st.fixes, errors: st.errors, not_configured: st.not_configured };
                const dark = vendorDarkMisses(imos, new Set(st.answered_imos ?? []));
                newlyDark.push(...dark);
                return { fixes: st.fixes, errors: st.errors, not_configured: st.not_configured, answered_empty: dark };
              },
            });
            answeredEmptyUnion = [...new Set([...(answeredEmptyUnion ?? []), ...newlyDark])];
            // a dead vendor layer is NOT a backlog (the pro-poll doctrine)
            relightDeferred = rl.not_configured ? 0 : rl.deferred;
            const darkNames = cohort.filter((c) => newlyDark.includes(c.imo)).map((c) => c.name).slice(0, 40);
            relightNote =
              `relight (golden-QA loop 3 final — the dark-hull recovery): ${cohort.length} registry-known dark hull(s) in-capture on the last known fix or never positioned (${cohort.filter((c) => c.dark === "stale_fix").length} stale-fix / ${cohort.filter((c) => c.dark === "no_position").length} never-positioned — fixes older than the ${CIRCLE_READ_WINDOW_H / 24} d circle window are INVISIBLE to this run; discovery is not judgment, a dark hull is re-illuminated, not dropped), ${ask.length} to ask band-fit-first/nearest-first` +
              (vendorDarkExcluded.length
                ? ` (${vendorDarkExcluded.length} vendor-dark EXCLUDED — no transmission when asked earlier this run; the answered_empty doctrine, never silently re-asked)`
                : "") +
              ` → ${rl.asked} asked (pro tier, ${rl.chunks}× ${PRO_POLL_CHUNK}-imo slices through the ais worker's own batch, ${Math.round(rl.spentMs / 1000)} s of the ${Math.round(relightBudgetMs / 1000)} s shared-window remainder), ${rl.answered} RELIT` +
              (rl.answered > 0
                ? ` — the SLIDE RULE: a relit hull stays OUT of THIS board (her fix landed fresh through the worker's own write path and the NEXT run's circle read sees her; never fake a fresh position into the current compose)`
                : "") +
              (rl.answered_empty
                ? `, ${rl.answered_empty} vendor-dark (no current transmission — named misses${darkNames.length ? `: ${darkNames.join(", ")}${newlyDark.length > darkNames.length ? " …" : ""}` : ""}; counted into answered_empty, ${answeredEmptyUnion.length} this run — never re-asked this chain)`
                : "") +
              `, ` +
              (rl.not_configured
                ? `${rl.deferred} unasked — AIS provider NOT CONFIGURED: no re-queue (a dead vendor layer answers nothing), named, never hidden`
                : `${rl.deferred} DEFERRED (the shared window ran out — never asked, re-queued next slice through \`next\`)` +
                  `${rl.deferredNames.length ? ` — deferred named (first ${rl.deferredNames.length}): ${rl.deferredNames.join(", ")}${rl.deferred > rl.deferredNames.length ? " …" : ""}` : ""}`);
            resliceLog.push(relightNote);
            resliceLog.push(...rl.errors.slice(0, 5));
          }
        } catch (e) {
          resliceLog.push(`relight pass failed: ${(e as Error).message.slice(0, 120)} — the enrich chain continues; named, never fatal (golden-QA loop 3)`);
        }
      }
      // ---- golden-QA loop 3 (run 4a4f32ac): THE ROUTE-LEG PREFETCH. Price
      // times an employed passage THROUGH her discharge by routing fix →
      // destination; foreign discharge ports sit off the baked routing grid,
      // the routeNmMemo throw killed 117 hulls (10 goldens) as
      // discharge_timing_unverifiable. The enrich phase owns the spend
      // (X44.13b): the legs are bought HERE into the PERMANENT sea_route_cache
      // (a port-pair is bought once, ever); price reads them CACHE-ONLY.
      let routePrefetchNote: string | null = null;
      let routePrefetchDeferred = 0;
      if (phase === "enrich") {
        if (!persist) {
          // a dry run never spends vendor money (the statics doctrine)
          routePrefetchNote = "route prefetch skipped on a dry run (persist=false) — no leg is bought and nothing is written (golden-QA loop 3)";
          resliceLog.push(routePrefetchNote);
        } else try {
          // the lane cohort IS the pro-poll cohort (same selection, same
          // skips) — exactly the hulls price will compose
          const { data: ownRows } = await db
            .from("open_tonnage_current")
            .select("imo")
            .eq("tenant_id", tenant_id)
            .not("imo", "is", null)
            .limit(500);
          const ownBookImos = new Set((ownRows ?? []).map((r) => r.imo as number).filter((i): i is number => i != null));
          const cohort = selectProPollCohort(sweptPos, registryByImo, {
            center: circleCenter,
            bandMinDwt: band.min_dwt,
            edgeCeilingDwt: band.part_loader_max_dwt ?? band.max_dwt,
            skipImos: ownBookImos,
          });
          // resolve each distinct destination text ONCE through the X46.3
          // machinery — the deterministic waterfall first, the PERMANENT
          // dest_resolutions cache for the residue. NEVER a model call here:
          // the dest batch above already asked over this window (and the
          // queue), and the enrich spend for routes is the vendor route buy.
          const destTexts = [...new Set(cohort
            .map((c) => sweptPos.get(c.imo)?.destination_text?.trim())
            .filter((t): t is string => !!t))];
          const resolvedByText = new Map<string, DestResolution | null>();
          await pool(destTexts, 12, async (t) => {
            try {
              let r: DestResolution | null = await resolveDestinationDeterministic(db, t);
              if (r.resolved_by === "unresolved") r = (await cachedDestResolution(db, t)) ?? r;
              resolvedByText.set(t, r);
            } catch {
              resolvedByText.set(t, null); // one bad text never takes the prefetch down
            }
          });
          const employedLegs = selectRoutePrefetchCohort(cohort, sweptPos, (t) => resolvedByText.get(t) ?? null);
          // X49.1: the GATE's legs ride the same budgeted buy — from each
          // cohort hull's expected free position (her discharge destination
          // when employed, her current fix when ballast/idle) to the order's
          // load port, so the sea feasibility gate reads them cache-only at
          // price time. The load end is the circle center's coordinates —
          // exactly the gate's POL end, keys matching by construction.
          const gateLegs = selectGatePrefetchLegs(cohort, sweptPos, (t) => resolvedByText.get(t) ?? null,
            { lat: circleCenter.lat, lon: circleCenter.lon }, order.load_port);
          const legs = [...employedLegs, ...gateLegs];
          if (legs.length === 0) {
            routePrefetchNote = `route prefetch: nothing to buy — the ${cohort.length}-hull lane cohort carries no resolved voyage-end destination this slice (golden-QA loop 3)`;
            resliceLog.push(routePrefetchNote);
          } else {
            const rp = await routePrefetchBudgeted(legs, {
              budgetMs: ROUTE_PREFETCH_BUDGET_MS,
              route: async (from, to) => {
                const vr = await vendorSeaRouteNm(db, from, to);
                return vr != null ? { nm: vr.distance_nm, source: vr.source } : null;
              },
            });
            // a dead vendor layer is NOT a backlog (the pro-poll doctrine)
            routePrefetchDeferred = rp.not_configured ? 0 : rp.deferred;
            routePrefetchNote =
              `route prefetch: ${employedLegs.length} employed-passage leg(s) fix→destination + ${gateLegs.length} X49.1 gate leg(s) free-position→POL (the lane cohort, in its own order) → ` +
              `${rp.cacheHits} already cached (free), ${rp.bought} BOUGHT into the permanent sea_route_cache, ${rp.vendorMisses} vendor miss(es)` +
              (rp.not_configured
                ? ` — AIS vendor NOT CONFIGURED: no re-queue (a dead vendor layer answers nothing), named, never hidden`
                : rp.deferred
                  ? `, ${rp.deferred} DEFERRED (budget ${Math.round(ROUTE_PREFETCH_BUDGET_MS / 1000)} s — never asked, re-queued next slice)` +
                    `${rp.deferredNames.length ? ` — deferred named (first ${rp.deferredNames.length}): ${rp.deferredNames.join(", ")}${rp.deferred > rp.deferredNames.length ? " …" : ""}` : ""}`
                  : "") +
              ` (golden-QA loop 3 / X49.1)`;
            resliceLog.push(routePrefetchNote);
            resliceLog.push(...rp.errors.slice(0, 5));
          }
        } catch (e) {
          resliceLog.push(`route prefetch failed: ${(e as Error).message.slice(0, 120)} — the enrich chain continues; named, never fatal (golden-QA loop 3)`);
        }
      }
      if (phase === "enrich") {
        // slices until nothing is deferred — every slice its OWN invocation
        // (the SOW's bounded-slices-own-cursor pattern; 0094's checked marker
        // IS the cursor). Depth-capped against a vendor that never answers.
        // Statics, the cohort pro-poll, the dark-hull relight and the route
        // prefetch share the cursor: ANY backlog means another enrich slice,
        // and all drain before price composes. X55.4: the DECISION is
        // returned, never self-fired — the loop reads `next` and calls the
        // lane again with those args. The relight's deferral state needs no
        // carriage: the cohort is RE-DERIVED every slice (an unasked dark
        // hull is still dark, still in-capture — she re-enters), and its
        // vendor-dark misses ride `next.answered_empty` with the pro-poll's.
        const deferredCount = staticsDeferred + proPollDeferred + routePrefetchDeferred + relightDeferred;
        const next: "enrich" | "price" = deferredCount > 0 && depth < 8 ? "enrich" : "price";
        // the answered-empty exclusion rides ONLY the enrich calls — price
        // never pro-polls, and a fresh RUN starts with the empty set
        return { status: 202, body: {
          status: "in_progress", phase_completed: `enrich[${depth}]`,
          next_phase: next,
          next: {
            phase: next,
            depth: next === "enrich" ? depth + 1 : 0,
            lane_slice: 0,
            ...(next === "enrich" && answeredEmptyUnion?.length ? { answered_empty: answeredEmptyUnion.slice(0, 2000) } : {}),
          },
          deferred: { statics: staticsDeferred, pro_poll: proPollDeferred, route_prefetch: routePrefetchDeferred, relight: relightDeferred, total: deferredCount },
          statics: staticsNote, pro_poll: proPollNote, route_prefetch: routePrefetchNote, relight: relightNote,
          relight_cohort: relightCohortSize, relight_top: relightTop,
          notes: resliceLog.slice(-5),
          detail: next === "enrich"
            ? `${deferredCount} hull(s) still unasked — the next enrich slice buys them on a fresh invocation; call again with \`next\``
            : "statics + the cohort pro-poll + the dark-hull relight + the route prefetch drained — the price phase composes and persists the board; call again with `next`",
        } };
      }
      // ---- X42.34 S3: THE BAND FILTERS THE SIZED POOL — zero vendor calls.
      // Unsized-after-statics = a vendor miss, named; out-of-band = dropped,
      // named. Only survivors cost a pro position (S4).
      // X46.1(c): on a CAPPED stem the band's cap is the NORMAL cohort's
      // boundary, not the fleet's — an over-band hull up to the part-loader
      // ceiling can still take the stem as a part cargo, so she is KEPT and
      // ranks as the EDGE cohort behind the widen-ask (X44.12a). The live Novo
      // run dropped 10,852 hulls here, the 32–40k part-loaders among them.
      // X50.1: board-served rows run through the SAME filter (applyBandFilter
      // is the extracted seam) — the board is the input, never the verdict.
      const edgeCeiling = band.part_loader_max_dwt ?? band.max_dwt;
      const { bandDropped, unsizedHulls, edgeKept } = applyBandFilter(vendorRows, sweptPos, registryByImo, band);
      if (edgeKept.length) resliceLog.push(`band ${band.min_dwt.toLocaleString()}–${band.max_dwt.toLocaleString()}: ${edgeKept.length} over-band part-loader(s) KEPT as the EDGE cohort behind the widen-ask (X46.1c — the cohort split applies to capped stems too; admission ceiling ${edgeCeiling.toLocaleString()} dwt) — ${edgeKept.slice(0, 5).join(", ")}${edgeKept.length > 5 ? " …" : ""}`);
      if (bandDropped.length) resliceLog.push(`band ${band.min_dwt.toLocaleString()}–${band.max_dwt.toLocaleString()}: ${bandDropped.length} out-of-band dropped (S3)${edgeCeiling !== band.max_dwt ? ` (beyond the ${edgeCeiling.toLocaleString()} dwt part-loader ceiling, X46.1c)` : ""} — ${bandDropped.slice(0, 5).join(", ")}${bandDropped.length > 5 ? " …" : ""}`);
      if (unsizedHulls.length) resliceLog.push(`${unsizedHulls.length} hull(s) unsized even after vessel_info — vendor misses, named (S3): ${unsizedHulls.slice(0, 5).join(", ")}${unsizedHulls.length > 5 ? " …" : ""}`);

      // ---- bounty #1: matching_candidates.imo is FK'd to vessels(imo) — a
      // swept ship the registry has never seen would fail the WHOLE batch
      // insert atomically (after the paid sweep, with the run row orphaned).
      // The registry grows from vendor discovery (the X35 doctrine): minimal
      // stubs, name from the vendor row, never invented particulars.
      // persist-gated (verify N1): a DRY RUN must not mutate the registry.
      if (persist) {
        const stubs = [...vendorRows.values()]
          .filter((v) => v.imo != null && !registryByImo.has(v.imo))
          .map((v) => ({
            imo: v.imo!,
            name: v.name ?? `IMO ${v.imo}`,
            ...(v.deadweight != null ? { dwt: v.deadweight } : {}),
            ...(v.year_built != null ? { built_year: v.year_built } : {}),
          }));
        for (let i = 0; i < stubs.length; i += 200) {
          const { error: sErr } = await db.from("vessels").upsert(stubs.slice(i, i + 200), { onConflict: "imo", ignoreDuplicates: true });
          if (sErr) throw new Error(`vessel stubs: ${sErr.message} — the candidates insert would fail the FK`);
        }
      }

      // ---- X42.34 S4 + X44.13b (golden-QA loop 3): PRICE NEVER POLLS THE
      // VENDOR. The inline pro-poll of up to 2,000 band survivors was the
      // wire block that twice killed the phase at the 800 s ceiling
      // (FUNCTION_INVOCATION_TIMEOUT on the Novo QA run). Price composes from
      // STORED fixes — swept positions (in-radius read) + dest-captured +
      // whatever earlier pro polls already wrote. Fresh polls belong to the
      // enrich chain and the ais verifier, which the run fires out-of-band.
      const provider = new DatalasticProvider();
      void provider; // constructed for interface parity — price makes no vendor call
      const positionErrors: string[] = [];
      // X44.13b: price composes from stored fixes only — the note says what
      // the DB held, and the fresh-poll ownership is named
      const positionNote: string | null = `price composes from stored fixes (swept + dest-captured + previously polled) — no vendor call in this phase; fresh pro polls belong to the enrich chain and the ais verifier (X44.13b, golden-QA loop 3)`;
      const fixes: Awaited<ReturnType<typeof provider.latestPositions>>["fixes"] = [];
      const fixByImo = new Map(fixes.map((f) => [f.imo, f]));
      // X42.34 S1/S4: the circle's swept positions seed the fix map (a hull
      // whose pro poll missed keeps her swept fix — draught/ETA refine when
      // pro answers); dest-captured hulls' swept positions likewise (X42.33d)
      for (const [imo, sp] of sweptPos) {
        if (fixByImo.has(imo)) continue;
        fixByImo.set(imo, {
          imo, lat: sp.lat, lon: sp.lon,
          draughtM: sp.draught_m ?? undefined,
          destinationText: sp.destination_text ?? undefined,
          observedAt: sp.observed_at,
          source: "ais_swept",
        });
      }
      for (const [imo, cp] of capturedPos) {
        if (fixByImo.has(imo)) continue;
        fixByImo.set(imo, {
          imo, lat: cp.lat, lon: cp.lon,
          draughtM: cp.draught_m ?? undefined,
          destinationText: cp.destination_text,
          observedAt: cp.observed_at,
          source: "ais_discovered",
        });
      }

      stamp("band filter done");
      // ---- the desk's tonnage pool rides the same list. Bounty #3: only OWN
      // heard rows override a paid live fix (a heard position outranks the
      // vendor snapshot); market-released and AIS-inferred pool rows FILL
      // gaps the sweep did not cover, they never displace a live fix.
      const { pool: tonnagePool } = await buildTonnagePool(db, tenant_id);
      stamp(`tonnage pool built (${tonnagePool.length} rows)`);
      const ownPool = tonnagePool.filter((c) => (c.pool_source ?? "own") === "own");
      const inferredPool = tonnagePool.filter((c) => (c.pool_source ?? "own") !== "own");
      const ownImos = new Set(ownPool.map((c) => c.imo).filter((x): x is number => x != null));

      const fleet: LaneFleetRow[] = [];
      for (const [imo, v] of vendorRows) {
        if (ownImos.has(imo)) continue; // the heard position outranks the vendor snapshot
        const reg = registryByImo.get(imo) ?? null;
        const fix = fixByImo.get(imo) ?? null;
        const dwt = v.deadweight ?? reg?.dwt ?? null;
        fleet.push({
          imo,
          name: v.name ?? reg?.name ?? `IMO ${imo}`,
          dwt,
          vessel_class: reg?.vessel_class ?? sizeClassFor(dwt), // ONE class per row (bounty #4)
          built_year: v.year_built ?? reg?.built_year ?? null,
          draft_m: reg?.summer_draft_m ?? null,
          position: fix
            ? {
                lat: fix.lat,
                lon: fix.lon,
                status: fix.status ?? null,
                draught_m: fix.draughtM ?? null,
                course_deg: fix.courseDeg ?? null,
                destination_text: fix.destinationText ?? null,
                // X42.33(d): the captured hull's resolved destination code —
                // the lane's inbound_laden path reads it
                dest_port_code: capturedPos.get(imo)?.dest_port_code ?? null,
                eta_utc: fix.etaUtc ?? null,
                // golden-QA loop 2: the fix's AGE rides the row — the lane
                // flags anything older than 96 h, never drops it
                fix_age_d: Math.round(((Date.now() - Date.parse(fix.observedAt)) / 86_400_000) * 10) / 10,
                at_load_area: (() => {
                  // X44.13(c): bbox short-circuit — nearestPort walks the
                  // whole gazetteer per call; at basin scale (19k hulls) that
                  // alone is minutes of CPU for a flag that is false for
                  // every hull not already sitting at the load port.
                  // X55.10: the attribution index is the gazetteer's — a
                  // failed entry warm (named in resliceLog) skips the flag,
                  // never a cold throw mid-loop
                  if (!gazOk) return false;
                  if (greatCircleNm([circleCenter.lat, circleCenter.lon], [fix.lat, fix.lon]) > 40) return false;
                  const np = nearestPort(fix.lat, fix.lon);
                  return np != null && np.code === order.load_port && np.nm <= 25;
                })(),
              }
            : null,
          confidence: 0.7, // vendor AIS snapshot — seen, not heard
        });
      }
      const sweptImos = new Set(vendorRows.keys());
      for (const c of [...ownPool, ...inferredPool]) {
        if ((c.pool_source ?? "own") !== "own" && c.imo != null && sweptImos.has(c.imo)) continue; // the live fix already covers her
        fleet.push({
          imo: c.imo,
          name: c.name,
          dwt: c.dwt,
          vessel_class: c.vessel_class ?? sizeClassFor(c.dwt),
          built_year: c.built_year ?? null,
          draft_m: c.draft_m ?? null,
          position: null, // heard, not AIS-backed — the lane says so on the row
          pool_source: c.pool_source ?? "own", // golden-QA loop 4: the slice partition's rider predicate — own-book/heard rows ride slice 0 always
          open_date: c.open_date ?? null,
          open_date_source: c.open_date_source ?? "assumed",
          open_port_code: c.open_port ?? null,
          open_ports: c.open_ports,
          open_member_coords: c.open_member_coords, // X55.10: gazetteer member coords ride with the range
          open_position_kind: c.open_position_kind,
          heard: (c.pool_source ?? "own") === "own", // market/ais_inferred rows are NOT heard (bounty #7)
          confidence: c.confidence,
        });
      }

      // X55.2 — demand-driven identity, fire point (a): a NAME-ONLY pool row
      // rides this live order's board name-only with the X42.11(c)
      // pending-identity marker (c.resolution — "pending_alias"/"unresolved"),
      // and a fix + statics can never key on her until an IMO lands. The
      // vessel-find cron is dead; the circle hit IS the trigger — the
      // instrument fires for these names HERE, out-of-band (the route's
      // {names} mode), and the X35.0 backoff rides as a DEDUP: the next slice
      // or run re-asking the same hull inside the window answers from the
      // cache, never a re-bought call. Capped per run, never fatal.
      const identityAskNames = [...new Set(
        tonnagePool
          .filter((c) => c.imo == null && typeof c.name === "string" && c.name !== "unknown")
          .map((c) => c.name),
      )].slice(0, LANE_IDENTITY_ASK_CAP);
      if (identityAskNames.length > 0) {
        const origin = process.env.APP_ORIGIN ?? args.origin;
        if (!origin) {
          resliceLog.push(`X55.2: ${identityAskNames.length} name-only board member(s) need identity, but no dispatch origin exists (APP_ORIGIN unset, none passed) — the ask is SKIPPED this run (named, never silent)`);
        } else {
          try {
            await fetch(`${origin}/api/workers/vessel-find`, {
              method: "POST",
              headers: { "content-type": "application/json", "x-ingest-secret": secret },
              body: JSON.stringify({ names: identityAskNames }),
              signal: AbortSignal.timeout(5_000),
            });
            resliceLog.push(`X55.2: fired the on-demand identity instrument for ${identityAskNames.length} name-only board member(s) (${identityAskNames.slice(0, 5).join(", ")}${identityAskNames.length > 5 ? " …" : ""}) — same-window re-asks are cache hits (the backoff is the dedup, not a metronome)`);
          } catch { /* a timeout IS the dispatch confirmation — the instrument runs untethered */ }
        }
      }

      // golden-QA loop 4: THE PARTITION. The compose fold (X44.13c) and the
      // lane-input fold (golden-QA R2) are both DEAD — cuts whose "they
      // re-rank next run" note was provably false across four runs
      // (the same hulls lose the nearest-N race every time as coverage
      // densifies; run cd6147f1: 31 of 44 missing golden hulls were nowhere
      // in the run). The price phase now SLICES — the enrich pattern ported
      // to price: the full post-S3 fleet is rebuilt identically every slice
      // (the pre-lane stages are read-only and cache-served), then windowed
      // by the deterministic laneSliceWindows partition, and only THIS
      // slice's window pays the evidence tail (dwell walk, the funnel).
      const { windows: laneWindows, positioned: positionedCount, riders: riderCount } = laneSliceWindows(fleet);
      const totalSlices = laneWindows.length;
      if (laneSlice >= totalSlices) {
        resliceLog.push(`price slice ${laneSlice} is beyond the rebuilt partition (${totalSlices} window(s) — the fleet shifted between hops); clamping to the final window — the delete-before-insert keeps the overlap idempotent`);
        laneSlice = totalSlices - 1;
      }
      const laneFleet = laneWindows[laneSlice];
      const sliceNote = laneSliceNote({ lane_slice: laneSlice, total_slices: totalSlices, window: LANE_INPUT_FOLD, positioned: positionedCount, riders: riderCount });
      resliceLog.push(sliceNote);

      // X40.5d — the static-position check needs dwell days on EVERY
      // candidate (a check that is never populated is a dead check — bounty).
      // Two queries per imo: the newest contiguous cluster (0.05 nm), and
      // the OLDEST fix inside the 60-day window — if the oldest is IN the
      // cluster the dwell is ≥60 d and the quarantine fires even for the
      // densest watched ship (a row-bounded limit could never reach 45 d —
      // verify residual #4). Heard rows keep null (no evidence — stated).
      let dwellNote: string | null = null;
      {
        const dwellErrors: string[] = [];
        const windowStart = new Date(Date.now() - 60 * 86_400_000).toISOString();
        // golden-QA loop 4: the evidence tail runs on the SLICE'S WINDOW, not
        // the whole fleet — the window is the spend bound (the fold is dead)
        stamp(`behaviour facts: walking ${laneFleet.filter((f) => f.imo != null && f.position != null).length} hull(s)`);
        await pool(laneFleet.filter((f) => f.imo != null && f.position != null), 16, async (row) => {
          const [recent, oldestInWindow] = await Promise.all([
            db.from("vessel_positions").select("ts, lat, lon").eq("imo", row.imo!).order("ts", { ascending: false }).limit(200),
            db.from("vessel_positions").select("ts, lat, lon").eq("imo", row.imo!).gte("ts", windowStart).order("ts", { ascending: true }).limit(1).maybeSingle(),
          ]);
          if (recent.error) { dwellErrors.push(`${row.name}: dwell — ${recent.error.message.slice(0, 100)}`); return; }
          const rows = recent.data ?? [];
          if (rows.length < 2) return;
          const anchor = rows[0];
          const inCluster = (f: { lat: number; lon: number }) =>
            Math.abs(f.lat - (anchor.lat as number)) <= 0.05 && Math.abs(f.lon - (anchor.lon as number)) <= 0.05;
          let oldest = rows[0];
          for (const f of rows) {
            if (inCluster(f as { lat: number; lon: number })) oldest = f;
            else break; // the cluster is contiguous from the newest fix
          }
          const oldRow = oldestInWindow.data;
          if (oldRow && inCluster(oldRow as { lat: number; lon: number })) {
            // the oldest fix in the window is where she still is — the dwell
            // EXCEEDS the window (lower bound, stated; it only grows)
            row.days_stationary = Math.round(((Date.parse(anchor.ts as string) - Date.parse(oldRow.ts as string)) / 86_400_000) * 10) / 10;
          } else {
            const span = (Date.parse(anchor.ts as string) - Date.parse(oldest.ts as string)) / 86_400_000;
            if (span > 0) row.days_stationary = Math.round(span * 10) / 10;
          }
        });
        if (dwellErrors.length > 0) dwellNote = `dwell evidence errors (${dwellErrors.length}): ${dwellErrors.slice(0, 3).join(" · ")}`;
      }

      // ---- the environment, every number with its basis
      const portCodes = [order.load_port, order.disch_port].filter((x): x is string => !!x);
      // X46.4: the fuel number rides the ONE read path — the TCT estimator,
      // this env and run_estimate all call bunkerQuote, so the same route
      // prices the same fuel in every lane (staleness named on the basis).
      const bunkerQ = await bunkerQuote(db, {
        load: order.load_port, disch: order.disch_port,
        fallbackUsd: cfg.bunker_price_fallback_usd,
      });
      const { data: pctx } = await db
        .from("port_context")
        .select("port_unlocode, as_of, war_risk_level, congestion_days, da_estimate_usd")
        .in("port_unlocode", portCodes);
      const ctxByPort = new Map((pctx ?? []).map((p) => [p.port_unlocode as string, p]));
      const maxRisk = portCodes.reduce((acc, code) => {
        const lvl = ctxByPort.get(code)?.war_risk_level as number | null | undefined;
        return lvl != null && lvl > (acc ?? -1) ? lvl : acc;
      }, null as number | null);
      const riskNote = maxRisk == null
        ? "no war_risk_level on the itinerary's ports in port_context — unrated, not rated-safe"
        : `itinerary war_risk_level ${maxRisk} per port_context (${portCodes
            .map((c) => `${c}: ${(ctxByPort.get(c)?.war_risk_level as number | null) ?? "—"} @ ${(ctxByPort.get(c)?.as_of as string | null) ?? "no date"}`)
            .join(", ")})`;

      // declared here, FILLED by the ballast prefetch below (same reference —
      // the lane reads it when the funnel runs, after the fill)
      const vendorBallastNmByImo = new Map<number, { nm: number; basis: string }>();
      // X44.11: the risk areas come from the TABLE (the seat proposes into
      // it; the desk confirms once) — a failed read degrades loudly to the
      // code fallback inside loadRiskAreas, never to zero gates.
      const riskAreasLoaded = await loadRiskAreas(db as never);
      if (riskAreasLoaded.note) resliceLog.push(riskAreasLoaded.note);
      const env: LaneEnv = {
        riskAreas: riskAreasLoaded.areas,
        vendorBallastNmByImo,
        now: new Date(),
        routeNm,
        // golden-QA loop 3: the discharge-ETA leg off the PERMANENT
        // sea_route_cache, CACHE-ONLY — the enrich phase's route prefetch
        // bought it, and a miss is the answer, NEVER a fetch (X44.13b's price
        // purity is pinned by the cacheOnly hole-close in sea-route.ts).
        // Memoized per run on the cache key: hulls sharing an anchorage and a
        // discharge share one read.
        seaRouteCacheNm: (() => {
          const memo = new Map<string, Promise<{ nm: number; basis: string; waypoints?: [number, number][] | null } | null>>();
          return (from: { lat: number; lon: number } | { unlocode: string }, to: { lat: number; lon: number } | { unlocode: string }) => {
            const key = routeCacheKey(from, to);
            let p = memo.get(key);
            if (!p) {
              p = vendorSeaRouteNm(db, from, to, { cacheOnly: true })
                .then((vr) => (vr != null ? { nm: vr.distance_nm, basis: vr.basis, waypoints: vr.waypoints } : null));
              memo.set(key, p);
            }
            return p;
          };
        })(),
        // X42.34(S5): the ports' curated maxima for the draft gate (both ends)
        portMaxDraftFor: (code) => portMaxDraft.get(code) ?? null,
        // X42.33(k): one fresh re-poll before a trim quarantine — pro tier
        // (draught), through the provider (the vendor pool bounds it)
        repollFor: async (imo) => {
          const batch = await provider.latestPositions([imo], { pro: true });
          const f = batch.fixes.find((x) => x.imo === imo) ?? null;
          return f ? { draught_m: f.draughtM ?? null, observed_at: f.observedAt } : null;
        },
        resolvePort: (text) => matchPortCode(text),
        // X42.33(n): the gazetteer deep-resolve on artifact misses
        resolvePlaceAsync: (text) => resolvePlace(db, text),
        // X46.3: the dest_resolutions cache — the enrich phase's batched
        // model verdicts, consulted READ-ONLY here (price never calls a
        // model, X44.13b); memoized per run — the same text repeats hard
        // across hulls. A miss means no verdict was ever bought; the lane
        // quarantines with that named.
        destClassificationFor: (() => {
          const memo = new Map<string, Promise<DestResolution | null>>();
          return (text: string) => {
            const key = normalizeDestText(text);
            let p = memo.get(key);
            if (!p) { p = cachedDestResolution(db, text); memo.set(key, p); }
            return p;
          };
        })(),
        classHire: (cls) => {
          const preset = (CLASS_PRESET[cls] ?? CLASS_PRESET.supramax)();
          return { hire_usd_day: preset.t.altTce, basis: `the ${cls} preset's altTce (assumed — no live TC index feed; a procurement item)` };
        },
        indexTce: (cls) => {
          const preset = (CLASS_PRESET[cls] ?? CLASS_PRESET.supramax)();
          return { tce_usd_day: preset.t.altTce, basis: `the ${cls} preset's altTce (assumed — no live TC index feed)` };
        },
        bunkerPrice: () => ({ usd: bunkerQ.usd, basis: bunkerQ.basis }),
        indexDirection: () => null, // not wired — the Baltic feeds are a procurement item (market-feeds header)
        warRisk: () =>
          maxRisk != null && maxRisk >= 2
            ? { usd: cfg.war_risk_allowance_usd, basis: `fallback allowance $${cfg.war_risk_allowance_usd} (risk level ${maxRisk}; the insurance_context quote is not joined yet — surfaced, never silently embedded)` }
            : { usd: 0, basis: "no war-risk zone on the itinerary per port_context" },
        portCosts: () => {
          const loadDa = ctxByPort.get(order.load_port)?.da_estimate_usd as number | null | undefined;
          const dischDa = order.disch_port ? (ctxByPort.get(order.disch_port)?.da_estimate_usd as number | null | undefined) : 0;
          if (loadDa != null && (!order.disch_port || dischDa != null)) {
            return { usd: loadDa + (dischDa ?? 0), basis: `port_context da_estimate_usd (${portCodes.join(" + ")})` };
          }
          return { usd: cfg.port_costs_fallback_usd, basis: `fallback $${cfg.port_costs_fallback_usd} flat (the cargo-funnel convention; da_estimate_usd missing for ${portCodes.filter((c) => ctxByPort.get(c)?.da_estimate_usd == null).join(", ") || "none"})` };
        },
        riskZone: () => ({ level: maxRisk, note: riskNote }),
        // X40.5b.4: the load port's basin for the re-entrant heading check.
        // X55.10: the basin is derived from the port's GAZETEER coordinates
        // (the index warmed at entry; the demoted baseline covers
        // artifact-era codes) classified in the check's own vocabulary
        // (reEntrantBasinAt) — the artifact's PortSnap.basin answered graph
        // components ("ocean"/"caspian"), a vocabulary the check never
        // matched; this wiring makes the check real, and it never reads the
        // routing artifact for identity again.
        basinFor: (code) => {
          const coords = coordsForCode(gazetteerCached(), code);
          return coords ? reEntrantBasinAt(coords.lat, coords.lon) : null;
        },
        // golden-QA R2 loop 3: the port-proximity read for status-less fixes
        // (inradius carries no status; a bare fix inside an anchorage reads idle).
        // X55.10: gazetteer attribution index; a failed entry warm (named in
        // resliceLog) turns the read off rather than throwing mid-lane
        nearPortFor: (lat, lon) => {
          if (!gazOk) return null;
          const np = nearestPort(lat, lon);
          return np != null && np.nm <= 15 ? { code: np.code, nm: np.nm } : null;
        },
        // X40.5c — the behavioural gate's evidence. One TARGETED existence
        // query per area per ship (bbox + speed in SQL, limit 1, newest first)
        // — never a fat row pull that truncates the 12-month window to days
        // (bounty: limit(400) covered ~5.5 days for a watched ship). The
        // current-voyage free pass reads the pro fix's destination.
        trackFor: async (imo) => {
          const cutoff = new Date(Date.now() - cfg.risk_track_months * 30.5 * 86_400_000).toISOString();
          const portCalls: { area: string; at: string }[] = [];
          const corridorPresence: { corridor: string; at: string }[] = [];
          // "unwatched" vs "watched, provably absent" — one count up front
          const { count: fixCount } = await db
            .from("vessel_positions")
            .select("ts", { count: "exact", head: true })
            .eq("imo", imo)
            .gte("ts", cutoff);
          for (const area of Object.values(RISK_AREAS)) {
            const boxes = area.type === "transit" && area.bbox ? { corridor: area.bbox } : (area.port_boxes ?? {});
            for (const box of Object.values(boxes)) {
              let q = db
                .from("vessel_positions")
                .select("ts, speed_kn")
                .eq("imo", imo)
                .gte("ts", cutoff)
                .gte("lat", box[0]).lte("lat", box[1])
                .gte("lon", box[2]).lte("lon", box[3])
                .order("ts", { ascending: false })
                .limit(1);
              if (area.type === "call") q = q.lt("speed_kn", cfg.port_stay_speed_kn);
              const { data, error } = await q.maybeSingle();
              if (error) throw new Error(`track ${imo}/${area.key}: ${error.message}`);
              if (data) {
                if (area.type === "call") { portCalls.push({ area: area.key, at: data.ts as string }); break; }
                corridorPresence.push({ corridor: area.key, at: data.ts as string });
              }
            }
          }
          const fix = fixByImo.get(imo) ?? null;
          const goa = RISK_AREAS.goa;
          const inCorridor = fix && goa.bbox && fix.lat >= goa.bbox[0] && fix.lat <= goa.bbox[1] && fix.lon >= goa.bbox[2] && fix.lon <= goa.bbox[3] ? "goa" : null;
          // the unwatched distinction must NOT kill the free pass: a swept
          // ship with a LIVE pro fix (destination / corridor position) keeps
          // her current-voyage evidence even with zero timeseries rows —
          // that is exactly the majority the free pass was designed for
          // (verify NEW-1: the count guard dropped the whole swept fleet)
          if (!fix && (fixCount ?? 0) === 0 && portCalls.length === 0 && corridorPresence.length === 0) {
            return null; // unwatched — NOT the same claim as "watched, absent" (bounty)
          }
          return {
            portCalls,
            corridorPresence,
            currentLeg: fix ? { dep: null, dest: fix.destinationText ?? null, inCorridor } : null,
          };
        },
        operatorFor: async (imo) => {
          const { data: rec } = await db
            .from("vessel_ownership")
            .select("commercial_manager, commercial_manager_imo, operator, operator_imo, fetched_at")
            .eq("imo", imo)
            .maybeSingle();
          const name = (rec?.commercial_manager as string | null) ?? (rec?.operator as string | null) ?? null;
          const companyImo = (rec?.commercial_manager_imo as number | null) ?? (rec?.operator_imo as number | null) ?? null;
          // X45.1a: the SECOND plane — the hull's CURRENT commercial controllers
          // (TC links inside their validity window) key their own inheritance
          // fleet, co:imo when the company has an IMO else co:domain. An
          // expired link yields no key: out of "controls now", still in history.
          const commercial = await commercialControlKeysForImo(db, tenant_id, imo);
          if (!name && commercial.length === 0) return null;
          return { name, company_imo: companyImo, as_of: (rec?.fetched_at as string | null) ?? null, commercial_control: commercial };
        },
        zoneFlagsFor: (from, to) => {
          try {
            const r = routeBetween(from, to);
            const zm = (r as { zone_miles?: Record<string, number> }).zone_miles ?? {};
            return Object.entries(zm).filter(([, miles]) => (miles as number) > 0).map(([zone]) => zone);
          } catch {
            return [];
          }
        },
        // X42.33(q): the around-route for gate-failed rows (Cape etc.)
        routeAvoidNm: (from, to, avoidZones) => {
          try {
            return routeBetween(from, to, { avoid_zones: avoidZones }).distance_nm;
          } catch {
            return null; // no around-path — the row says so
          }
        },
      };

      // ---- the lane
      // ---- THE BALLAST PREFETCH. When the laden leg needed the vendor, the
      // load port is off the grid's raster — and then EVERY candidate's
      // ballast leg fails the same way, which leaves a full board "kept,
      // needs manual check" and nothing priced (order 3, loop 2). So the
      // vendor distances are bought HERE, through the pool, before the
      // funnel runs — never inside its per-candidate loop (the dest-capture
      // lesson: 175 s of serial network calls, with a slower vendor). The
      // permanent cache makes every later run of any order near-free.
      if (ladenNote?.includes("VENDOR-routed") && loadRef != null && typeof loadRef !== "string") {
        const PREFETCH_BUDGET_MS = 60_000;
        const t0 = Date.now();
        const rows = laneFleet.filter((f) => f.imo != null && f.position?.lat != null && f.position?.lon != null);
        let deferred = 0;
        await pool(rows, 8, async (row) => {
          if (Date.now() - t0 > PREFETCH_BUDGET_MS) { deferred++; return; }
          try {
            const vr = await vendorSeaRouteNm(db, { lat: row.position!.lat!, lon: row.position!.lon! }, { lat: loadRef.lat, lon: loadRef.lon });
            if (vr != null) vendorBallastNmByImo.set(row.imo!, { nm: vr.distance_nm, basis: vr.basis });
          } catch { /* one failed leg never blocks the board; the grid message names her */ }
        });
        resliceLog.push(`ballast prefetch: load port is off the grid's raster — ${vendorBallastNmByImo.size}/${rows.length} leg(s) vendor-routed through the cache${deferred ? `, ${deferred} deferred (60 s budget) — they stay "needs manual check"` : ""}`);
      }

      // golden-QA loop 4: the lane-input fold is dead — the window was
      // computed at the partition (right after fleet assembly, so the dwell
      // walk and the ballast prefetch pay only this slice's rows).

      // X49.3 — the cancelling must EXIST before the lane's gates run. A
      // spot/prompt order whose laycan resolves to nothing testable
      // ("spot, bss vessel's dates" — the TIRYANDAFIL defect: the gate
      // tested ETA against NOTHING and every hull passed) SYNTHESIZES its
      // cancelling from the laycan doctrine (now + the trade-custom window,
      // per basin/size when the desk scopes a row), stamped
      // laycan_synthesized so composed messages can say "basis prompt
      // dates" — never stated-looking. Registration's own X42.33o inference
      // (stamped on terms.laycan_inferred) is carried as synthesized too.
      // Neither stated nor synthesizable → the lane counts the gate INERT
      // (gates_inert on the run stats), never a silent pass.
      {
        const laycanOk = Number.isFinite(Date.parse(order.laycan_to ?? ""));
        const inferredStamp = (terms.laycan_inferred ?? null) as { rule?: string; from?: string; to?: string } | null;
        if (laycanOk && inferredStamp?.to != null) {
          order.laycan_synthesized = {
            from: inferredStamp.from ?? order.laycan_from ?? "",
            to: inferredStamp.to,
            rule: inferredStamp.rule ?? "unknown",
            note: `the registration-time X42.33o inference (rule ${inferredStamp.rule ?? "?"}) carried as the synthesized cancelling — basis prompt dates, never a stated window (X49.3)`,
          };
        } else if (!laycanOk) {
          const synth = await synthesizeCancelling(db, {
            text: [termsText, terms.laycan_text_from, terms.laycan_text_to]
              .filter((x): x is string => typeof x === "string" && x.trim() !== "")
              .join(" "),
            basin: basinKeyForPoint(circleCenter.lat, circleCenter.lon),
            size_class: sizeClassFor(Math.round((band.min_dwt + band.max_dwt) / 2)),
            now: new Date(),
          });
          if (synth) {
            if (!Number.isFinite(Date.parse(order.laycan_from ?? ""))) order.laycan_from = synth.from;
            order.laycan_to = synth.to;
            order.laycan_synthesized = synth;
            resliceLog.push(synth.note);
          }
          // nothing synthesizable → order keeps its nulls and the lane
          // counts gates_inert (X49.3) — named on the run, never silent
        }
      }

      stamp(`fleet assembled (${fleet.length} rows, ${laneFleet.length} into the lane) — entering the lane`);
      const lane = await runTonnageLane(order, laneFleet, env);
      stamp(`lane returned (${lane.candidates.length} candidates)`);
      const notes = [positionNote, dwellNote, staticsNote, ideaNote, circleNote, ladenNote, ...positionErrors.slice(0, 5).map((e) => `position: ${e}`)].filter(Boolean) as string[];

      // X42.20(d): every candidate carries its contact lane — direct, the
      // owner-fleet pivot (X37.4 order), or enrichment-queued. Part of the
      // run result, not a separate ask.
      const laneInfos = await attachLanes(db, tenant_id, lane.candidates);
      const laneOf = (i: number) => laneInfos[i] ?? { status: "enrichment-queued" as const, contact_ids: [], company_ids: [] };

      // ---- persist (matching_runs/candidates — the X2 tables, X40 detail in enrichment)
      // golden-QA loop 4: PRICE-PHASE SLICING (the enrich pattern ported to
      // price). A single-window run persists exactly as before; a fleet
      // bigger than the window composes in SLICES — slice 0 mints the run
      // row FIRST (the candidates FK to it, 0014) with `slicing:
      // {window, total_slices, completed: 0}`, every further slice recomputes
      // the SAME deterministic partition, persists its own window against the
      // carried run_id (delete-before-insert — a refire never doubles), and
      // RETURNS the next slice's call spec until the final slice finalizes
      // the board (X55.4: the loop drives; nothing self-dispatches). The slice
      // cap is the computed total_slices (bounded by the route's MAX guard).
      const isFinalSlice = laneSlice >= totalSlices - 1;
      const slicedRun = totalSlices > 1 || carriedRunId != null;
      let runId: string | null = null;
      let aisVerify: { dispatched: boolean; detail: string } | null = null;
      let slicingMeta: { window: number; total_slices: number; completed: number } | null = null;
      let completionNote: string | null = null;
      // the candidate rows, mapped once — either persist path injects run_id
      const candidateRows = lane.candidates.map((c, i) => ({
        tenant_id,
        imo: c.imo ?? null,
        name: c.name,
        score: c.fixability?.fixability_usd_day ?? null,
        eta_date: c.eta_date ?? null,
        ballast_nm: c.ballast_nm != null ? Math.round(c.ballast_nm) : null,
        flags: c.flags,
        enrichment: {
          lane: "x40",
          cohort: c.cohort, // X44.12a — the board split survives persistence
          dwt: c.dwt, built_year: c.built_year, trim: c.trim,
          readiness: c.readiness, pending_ops: c.pending_ops,
          free_at: c.free_at, slack_d: c.slack_d, idle_d: c.idle_d,
          fixability: c.fixability, clearing_freight_usd_mt: c.clearing_freight_usd_mt,
          be_freight_usd_mt: c.be_freight_usd_mt ?? null, tce_basis: c.tce_basis ?? null, cost_rank: c.cost_rank,
          motivation: c.motivation, well: c.well,
          // X42.20(d): the lane status rides the row
          lane_status: laneOf(i).status,
          lanes: { contact_ids: laneOf(i).contact_ids, company_ids: laneOf(i).company_ids, pivot: laneOf(i).pivot ?? null, note: laneOf(i).note ?? null },
          // golden-QA loop 4: lets the final slice rebuild the board's lanes
          // from the persisted rows, so the X48.2 aims fire over the WHOLE
          // composed board, never just the final window
          named_human: laneOf(i).named_human ?? null,
        },
      }));
      if (persist) {
        if (slicedRun) {
          const outcome = await persistLaneSlice(db, {
            tenant_id,
            cargo_order_id,
            lane_slice: laneSlice,
            total_slices: totalSlices,
            window: LANE_INPUT_FOLD,
            fleet_rows: fleet.length,
            positioned: positionedCount,
            riders: riderCount,
            run_id: carriedRunId,
            mint: {
              requirement: { ...order, lane: "x40" },
              graph_version: "navore-tonnage-lane/x40",
              stages: {
                ...lane.stages,
                band: { min_dwt: band.min_dwt, max_dwt: band.max_dwt, constants_mt: band.constants_mt, regime: band.regime, branch: band.branch, option_direction: band.option_direction, widened_down: band.widened_down, part_loader_max_dwt: band.part_loader_max_dwt, notes: band.notes },
                headlines: [...lane.headlines, `price slicing (golden-QA loop 4): composing, slice 0 of ${totalSlices} — ${positionedCount.toLocaleString()} positioned swept hulls windowed by imo at ${LANE_INPUT_FOLD} a slice (+ ${riderCount} own-book/heard/unpositioned row(s) riding slice 0); the compare reads candidates by run_id, so a mid-chain read sees a PARTIAL board (named) — the final slice overwrites these headlines with the full picture`],
                status: "composing",
                unresolved: [], // appended by the shared merge — one code path, refire-safe
                unpriced: [],
                dropped: [],
                reslices: resliceLog,
                notes,
              },
            },
            append: {
              unresolved: lane.unresolved,
              unpriced: lane.unpriced.map((c) => ({ name: c.name, imo: c.imo ?? null, dwt: c.dwt ?? null, free_at: c.free_at, note: "below the pricing fold — no breakeven (X42.33h)" })),
              dropped: lane.dropped,
              reslice_note: sliceNote,
              summary: { candidates: lane.candidates.length, unresolved: lane.unresolved.length, spec_in: lane.stages.spec.in, spec_out: lane.stages.spec.out, laycan_in: lane.stages.laycan.in, laycan_out: lane.stages.laycan.out },
            },
            finalize: isFinalSlice,
            final_headlines: lane.headlines,
            candidates: candidateRows,
            window_imos: [...new Set(laneFleet.map((f) => f.imo).filter((i): i is number => i != null))],
          });
          runId = outcome.run_id;
          slicingMeta = { window: LANE_INPUT_FOLD, total_slices: totalSlices, completed: outcome.completed };
          completionNote = outcome.completion_note;
        } else {
          // a single-window run persists exactly as it always has
          const { data: run, error: runErr } = await db
            .from("matching_runs")
            .insert({
              tenant_id,
              cargo_order_id,
              requirement: { ...order, lane: "x40" },
              stages: {
                ...lane.stages,
                band: { min_dwt: band.min_dwt, max_dwt: band.max_dwt, constants_mt: band.constants_mt, regime: band.regime, branch: band.branch, option_direction: band.option_direction, widened_down: band.widened_down, part_loader_max_dwt: band.part_loader_max_dwt, notes: band.notes },
                headlines: lane.headlines,
                unresolved: lane.unresolved,
                unpriced: lane.unpriced.map((c) => ({ name: c.name, imo: c.imo ?? null, dwt: c.dwt ?? null, free_at: c.free_at, note: "below the pricing fold — no breakeven (X42.33h)" })),
                dropped: lane.dropped, // golden-QA loop 5: every drop survives with stage + reason — never a count-only graveyard
                reslices: resliceLog,
                notes,
              },
              graph_version: "navore-tonnage-lane/x40",
            })
            .select("id")
            .single();
          if (runErr) throw new Error(`run insert: ${runErr.message}`);
          runId = run.id as string;
          if (candidateRows.length) {
            const { error: candErr } = await db.from("matching_candidates").insert(candidateRows.map((r) => ({ run_id: runId, ...r })));
            if (candErr) throw new Error(`candidates insert: ${candErr.message}`);
          }
        }
      }

      // a dry run carries the partition truth too (nothing persisted — the
      // note below says so; the window/total are the display)
      if (slicingMeta == null && totalSlices > 1) {
        slicingMeta = { window: LANE_INPUT_FOLD, total_slices: totalSlices, completed: 0 };
      }

      // a mid-run slice persists its window and RETURNS the drive-forward
      // state — the end-of-run fires below ride the FINAL slice only (never
      // per-slice duplicates). X55.4: the next slice is the CALLER's move
      // (the loop), never a self-dispatch.
      if (!isFinalSlice) {
        if (persist && runId) {
          return { status: 202, body: {
            status: "in_progress", phase_completed: `price[${laneSlice}]`,
            run_id: runId,
            next_phase: "price",
            next: { phase: "price", depth: 0, lane_slice: laneSlice + 1, run_id: runId },
            slicing: slicingMeta,
            candidates: lane.candidates.length, unresolved: lane.unresolved.length,
            notes: resliceLog.slice(-5),
            detail: `price slice ${laneSlice} of ${totalSlices} persisted (${lane.candidates.length} candidate(s) against run ${runId}) — call again with \`next\`: slice ${laneSlice + 1} composes the next window on a fresh 800 s (golden-QA loop 4; the chain relay is retired, X55.4)`,
          } };
        }
        // a dry run does not chain — it reports its window and the partition
        notes.push(`dry run: price slice ${laneSlice} of ${totalSlices} shown — nothing persisted, nothing chained; a persisted run composes every window (golden-QA loop 4)`);
      }

      // golden-QA loop 4: the final slice's fires ride the WHOLE composed
      // board — a sliced run reads its persisted candidates back once (each
      // slice persisted its own window; the enrichment carries the lanes)
      let boardPairs: { c: { imo: number | null; name: string; be_freight_usd_mt: number | null }; lane: LaneInfo }[] | null = null;
      if (persist && isFinalSlice && runId && slicedRun) {
        const { data: boardRows, error: bErr } = await db.from("matching_candidates").select("imo, name, enrichment").eq("run_id", runId);
        if (bErr) {
          notes.push(`sliced-board read-back failed: ${bErr.message} — the end-of-run fires ride this slice's window only (named, never silent)`);
        } else {
          boardPairs = (boardRows ?? []).map((r) => {
            const enr = (r.enrichment ?? {}) as Record<string, unknown>;
            const ln = (enr.lanes ?? {}) as { contact_ids?: string[]; company_ids?: string[]; pivot?: LaneInfo["pivot"]; note?: string };
            return {
              c: { imo: (r.imo as number | null) ?? null, name: r.name as string, be_freight_usd_mt: (enr.be_freight_usd_mt as number | null) ?? null },
              lane: {
                status: (enr.lane_status as LaneInfo["status"] | undefined) ?? "enrichment-queued",
                contact_ids: ln.contact_ids ?? [],
                company_ids: ln.company_ids ?? [],
                ...(ln.pivot != null ? { pivot: ln.pivot } : {}),
                ...(ln.note != null ? { note: ln.note } : {}),
                ...(enr.named_human != null ? { named_human: enr.named_human as boolean } : {}),
              },
            };
          });
        }
      }
      const firePairs: { c: { imo?: number | null; name: string; be_freight_usd_mt?: number | null }; lane: LaneInfo }[] =
        boardPairs ?? lane.candidates.map((c, i) => ({ c, lane: laneOf(i) }));

      // X42.35(d): the verifier polls EXACTLY the fleet this run is
      // pricing — fired the moment the run's candidates are ALL persisted
      // (the final slice; intermediate slices fire nothing), never waiting
      // for the 9/29/49 clock's claim-derived subjects (that cron stays
      // as the safety net). A candidate-less run fires nothing.
      if (persist && isFinalSlice && runId) {
        const priceImos = boardPairs
          ? [...new Set(firePairs.map((x) => x.c.imo).filter((i): i is number => i != null && i > 0))].slice(0, 200)
          : [...new Set(lane.candidates.map((c) => c.imo).filter((i): i is number => i != null && i > 0))].slice(0, 200);
        if (priceImos.length) {
          const origin = process.env.APP_ORIGIN ?? args.origin;
          if (!origin) {
            aisVerify = { dispatched: false, detail: "no origin for the ais dispatch (APP_ORIGIN unset and the caller passed none)" };
          } else {
            aisVerify = await fireWorker(origin, secret, "/api/workers/ais", { imos: priceImos });
          }
          if (!aisVerify.dispatched) {
            notes.push(`ais verify dispatch failed (${aisVerify.detail}) — the 9/29/49 cron still polls the claim-derived set; the priced fleet's fresh fixes wait for it`);
          }
        }
      }

      // X55.4: the terminal needs no chain stand-down stamp — there is no
      // chain. The route fires `board_ready` on this 200, which is what a
      // parked loop waits on; the run row IS the durable state.

      // X42.20(e): zero-lane candidates enqueue to the operator ladder
      // AUTOMATICALLY, tagged with the run id — the named trigger is the
      // matching run itself (X42.8). The ladder's writeback flows the
      // results back to the run's candidate rows.
      // X42.33(r): the queue is ORDERED BY BOARD VALUE — the ladder's
      // capacity hits the best breakevens first, never 135 hulls equally.
      // golden-QA loop 4: firePairs is the WHOLE composed board on a sliced
      // run (read back above), the slice's own candidates otherwise.
      const byBoardValue = (a: { be_freight_usd_mt?: number | null }, b: { be_freight_usd_mt?: number | null }) =>
        (a.be_freight_usd_mt ?? Infinity) - (b.be_freight_usd_mt ?? Infinity);
      let enrichmentQueued = 0;
      let enrichmentDispatch: { dispatched: boolean; detail: string } = { dispatched: false, detail: "no zero-lane candidates" };
      const zeroLane = firePairs
        .filter((x) => x.lane.status === "enrichment-queued")
        .sort((a, b) => byBoardValue(a.c, b.c));
      if (zeroLane.length) {
        enrichmentQueued = zeroLane.length;
        try {
          const origin = process.env.APP_ORIGIN ?? args.origin;
          const res = await fetch(`${origin}/api/workers/operator-ladder`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-ingest-secret": secret },
            body: JSON.stringify({
              tenant_id,
              // X42.33(r): the best breakevens first — the ladder's capacity
              // is spent by board value, never first-come
              hulls: zeroLane.slice(0, 25).map((x, rank) => ({ imo: x.c.imo ?? null, vessel_name: x.c.name, rank: rank + 1 })),
              ...(runId ? { run_id: runId } : {}),
            }),
            signal: AbortSignal.timeout(5_000),
          });
          enrichmentDispatch = { dispatched: true, detail: `http ${res.status} — ${Math.min(25, zeroLane.length)} of ${zeroLane.length}, ordered by board value (X42.33r)` };
        } catch (e) {
          const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
          enrichmentDispatch = timeout
            ? { dispatched: true, detail: "dispatch confirmed by timeout — the ladder runs untethered" }
            : { dispatched: false, detail: (e as Error).message.slice(0, 200) };
        }
        if (!enrichmentDispatch.dispatched) {
          notes.push(`enrichment enqueue failed (${enrichmentDispatch.detail}) — the candidates carry enrichment-queued; the lane can be re-fired`);
        }
      }

      // X42.33(r), second half: a `company-known` candidate is the ALMOST-
      // reachable one — the company is on file with a domain, and nobody to
      // write to (BARANEE NAREE: Precious Shipping, domain known, zero
      // people). Only zero-lane candidates used to enqueue, so exactly these
      // got nothing. The status now TRIGGERS the X42.16 people-search
      // producer (inside the enrichment pipeline, which resolves the domain
      // off the company row) — ordered by board value, same as the ladder.
      let peopleSearchDispatch: { dispatched: boolean; detail: string } = { dispatched: false, detail: "no company-known candidates" };
      const companyKnown = firePairs
        .filter((x) => x.lane.status === "company-known" && x.lane.company_ids.length > 0)
        .sort((a, b) => byBoardValue(a.c, b.c));
      // dedupe company ids KEEPING board order — the best breakeven's company
      // is enriched first when the batch ceiling bites
      const ckCompanyIds: string[] = [];
      for (const x of companyKnown) {
        for (const id of x.lane.company_ids) if (!ckCompanyIds.includes(id)) ckCompanyIds.push(id);
      }
      if (ckCompanyIds.length) {
        try {
          const origin = process.env.APP_ORIGIN ?? args.origin;
          const res = await fetch(`${origin}/api/workers/enrich-contacts`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-ingest-secret": secret },
            body: JSON.stringify({ tenant_id, company_ids: ckCompanyIds.slice(0, 25), dry_cargo: true }),
            signal: AbortSignal.timeout(5_000),
          });
          peopleSearchDispatch = {
            dispatched: true,
            detail: `http ${res.status} — ${Math.min(25, ckCompanyIds.length)} of ${ckCompanyIds.length} company-known companies, ordered by board value (X42.33r)`,
          };
        } catch (e) {
          const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
          peopleSearchDispatch = timeout
            ? { dispatched: true, detail: "dispatch confirmed by timeout — the pipeline runs untethered" }
            : { dispatched: false, detail: (e as Error).message.slice(0, 200) };
        }
        notes.push(
          peopleSearchDispatch.dispatched
            ? `X42.33(r): ${ckCompanyIds.length} company-known candidate compan${ckCompanyIds.length === 1 ? "y" : "ies"} sent to people-search (X42.16) by board value — the almost-reachable hulls no longer get nothing`
            : `X42.33(r): people-search enqueue FAILED (${peopleSearchDispatch.detail}) — the company-known candidates stay almost-reachable; the lane can be re-fired`,
        );
      }

      // X48.2 — the board's contact pick is the signature-miner's REAL
      // trigger (X42.8/X42.35): a shortlist company with NO NAMED HUMAN
      // (company-known, or only role/anonymous mailboxes on its lane) fires a
      // TARGETED signature-mine for its domains NOW — the named signer lands
      // within one board composition, not one cron cycle. Bounded (deduped,
      // capped per board), idempotent (the signature_mine_runs claim table),
      // non-blocking (the 5 s cascade doctrine).
      let signatureMineDispatch: { fired: number; companies: string[] } = { fired: 0, companies: [] };
      {
        const origin = process.env.APP_ORIGIN ?? args.origin;
        if (!origin) {
          notes.push("signature-mine aims skipped — no origin for the dispatch (APP_ORIGIN unset and the caller passed none); the nightly sweep still covers them");
        } else {
          try {
            const { fired } = await fireSignatureMineAims(db, tenant_id, firePairs.map((x) => x.lane), (aim) =>
              fireWorker(origin, secret, "/api/workers/signature-mine", {
                tenant_id,
                sender_domains: aim.domains,
                limit: SIGNATURE_MINE_AIM_LIMIT,
              }).then((r) => {
                if (!r.dispatched) notes.push(`signature-mine aim for ${aim.company_id} dispatch failed (${r.detail}) — the nightly sweep still covers it`);
              }));
            signatureMineDispatch = { fired: fired.length, companies: fired.map((a) => a.company_id) };
          } catch (e) {
            notes.push(`signature-mine aims failed (${(e as Error).message.slice(0, 200)}) — the board stands; the nightly sweep still covers them`);
          }
        }
      }

      await appendAuditLog(db, "worker:tonnage-lane", {
        tenant_id, cargo_order_id, run_id: runId,
        fleet: fleet.length, vendor_rows: vendorRows.size, own_pool: ownPool.length, inferred_pool: inferredPool.length,
        reslices: resliceLog.length, candidates: lane.candidates.length, unresolved: lane.unresolved.length,
        // golden-QA loop 4: the slicing truth rides the run (null on a
        // single-window run — the board was composed in one pass, as before)
        slicing: slicingMeta,
        lane_statuses: {
          reachable: firePairs.filter((x) => x.lane.status === "direct").length,
          company_known: firePairs.filter((x) => x.lane.status === "company-known").length,
          owner_fleet: firePairs.filter((x) => x.lane.status === "owner-fleet").length,
          enrichment_queued: enrichmentQueued,
        },
        enrichment_dispatch: enrichmentDispatch,
        people_search_dispatch: peopleSearchDispatch,
        ais_verify: aisVerify, // X42.35(d): the priced fleet's verifier poll
        signature_mines: signatureMineDispatch, // X48.2: the human-less shortlist's targeted mines
      });

      return { status: 200, body: {
        run_id: runId,
        band: lane.band,
        regime: lane.regime,
        headlines: lane.headlines,
        day_rates: lane.day_rates,
        risk: lane.risk,
        gear: lane.gear,
        resweep_dates: lane.resweep_dates,
        // golden-QA loop 4: on a sliced run the body carries the FINAL
        // slice's window — the whole composed board is persisted against
        // run_id (the compare reads candidates by run_id); `slicing` says so
        candidates: lane.candidates.map((c, i) => ({ ...c, lane_status: laneOf(i).status, lanes: { contact_ids: laneOf(i).contact_ids, company_ids: laneOf(i).company_ids, pivot: laneOf(i).pivot ?? null, note: laneOf(i).note ?? null } })),
        unpriced: lane.unpriced, // X42.33(h): below the pricing fold, never ranked among the priced
        slicing: slicingMeta,
        completion: completionNote,
        lane_statuses: {
          // X42.33(e): ONLY sendable lanes count as reachable — company-only
          // edges (LIMNOS class) are their own count, never "direct"
          reachable: firePairs.filter((x) => x.lane.status === "direct").length,
          company_known: firePairs.filter((x) => x.lane.status === "company-known").length,
          owner_fleet: firePairs.filter((x) => x.lane.status === "owner-fleet").length,
          enrichment_queued: enrichmentQueued,
        },
        enrichment: enrichmentDispatch,
        // X42.35(d): the verifier fire for exactly the priced fleet — reported
        // separately so a run never looks like it verified what it skipped
        ais_verify: aisVerify,
        // X42.33(r): the company-known lane's own trigger, reported separately
        // — a run must never look like it enriched what it skipped
        people_search: peopleSearchDispatch,
        // X48.2: the human-less shortlist companies' targeted signature-mines
        // — fired at the pick, reported separately (the nightly cron is the
        // sweep-up, never the trigger)
        signature_mines: signatureMineDispatch,
        unresolved: lane.unresolved,
        dropped: lane.dropped,
        stages: lane.stages,
        verdict: lane.verdict ?? null,
        fleet: { vendor_rows: vendorRows.size, own_pool: ownPool.length, inferred_pool: inferredPool.length, positions: fixes.length, swept_in_circle: sweptPos.size, dest_captured: capturedPos.size },
        reslices: resliceLog,
        notes,
        config: lane.config, // echoed — the tunables are quotable per run (X40.10 "calibration, not constants")
      } };
  }, () => ({ claimed: 1, processed: 1, errors: [] as string[] }));
}
