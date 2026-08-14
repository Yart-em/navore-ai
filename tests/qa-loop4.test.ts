/**
 * golden-QA loop 4 (2026-08-14, run cd6147f1-2143-4a37-8003-59b19af6ccd6,
 * Novo→Bizerte — the board stuck while 31 of 44 missing golden hulls were
 * NOWHERE in the run):
 *
 *   1. THE LANE-INPUT FOLD BECOMES THE PRICE-PHASE WINDOW. The fold cut
 *      1,548 rows → 1,177 into the lane and the note claimed the rest
 *      "re-rank on the next run" — provably false across four runs (the
 *      same hulls lose the nearest-N race every time as coverage densifies).
 *      The fold exists because the 800 s platform ceiling kills the price
 *      phase past ~1,250 lane inputs (~1,152 land, ~1,550 die) — so the
 *      price phase now SLICES, the same doctrine the enrich phase proves:
 *      a deterministic imo-stable window partition, slice 0 mints the run
 *      row FIRST (the candidates FK to it, 0014), chained slices persist
 *      their windows against the carried run_id (delete-before-insert, so a
 *      watchdog refire never doubles), the run row's stages accumulate by
 *      slice index, and the final slice finalizes + fires the end-of-run
 *      dispatches exactly once.
 *   2. THE TRANSIT MARKS CARRY COORDINATES (the BAM TRITON class).
 *      WAYPOINT_PORTS was a bare Set of names, so the look-through
 *      quarantined "waypoint destination skaw carries no routable port and
 *      her re-entrancy is unconfirmed" while her re-entrant open position
 *      was computable. The map now carries each mark's {lat, lon}: a
 *      BALLAST hull bound for the mark reads re-entrancy THROUGH it (open
 *      AT the mark, free_at = the fix→mark ETA — grid first, then the
 *      sea-route cache CACHE-ONLY per the loop-3 pattern); a hull with no
 *      computable leg stays loudly unresolved exactly as before.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LANE_INPUT_FOLD, laneSliceWindows, laneSliceNote, mergeSliceStages, persistLaneSlice,
  type LaneSliceRow, type LaneSlicePersistInput, type LaneSliceSummary,
} from "../lib/engine/matching/lane-run";
import { WAYPOINT_PORTS, waypointCoordsFor } from "../lib/engine/matching/x40-config";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/* ── 1. the partition ───────────────────────────────────────────────────── */

test("partition: deterministic across rebuilds — the same fleet windows identically even with position jitter (imo is the stable key, NOT distance)", () => {
  const mk = (jitter: number): LaneSliceRow[] =>
    Array.from({ length: 1600 }, (_, i) => ({
      imo: 9300000 + ((i * 37) % 1600), // deliberately scrambled insertion order
      name: `H${(i * 37) % 1600}`,
      position: { lat: 44.6 + ((i * 37) % 1600) * 0.01 + jitter, lon: 37.9 + jitter },
    }));
  const a = laneSliceWindows(mk(0));
  const b = laneSliceWindows(mk(0.37)); // every fix drifted — distance order would re-shuffle, imo order cannot
  assert.equal(a.windows.length, 3, "1,600 positioned over the 700 window = 3 slices");
  assert.deepEqual(
    a.windows.map((w) => w.map((f) => f.imo)),
    b.windows.map((w) => w.map((f) => f.imo)),
    "positions drifting between slices never re-shuffle the windows",
  );
  // and the windows sort by imo ascending inside each slice
  const slice0Imos = a.windows[0].map((f) => f.imo ?? 0);
  assert.deepEqual([...slice0Imos].sort((x, y) => x - y), slice0Imos, "imo ascending — the stable key");
});

test("partition: own-book/heard (pool_source) and unpositioned rows ride slice 0 always; the union of the windows is the whole set", () => {
  const fleet: LaneSliceRow[] = [];
  for (let i = 0; i < 1500; i++) fleet.push({ imo: 9400000 + i, name: `SWEPT-${i}`, position: { lat: 44.6 + i * 0.005, lon: 37.9 } });
  fleet.push({ name: "OWN-UNPOSITIONED", position: null, pool_source: "own" });
  fleet.push({ name: "MARKET-HEARD", position: null, pool_source: "market" });
  fleet.push({ name: "NO-FIX", position: null }); // unpositioned even without a pool source — she rides slice 0
  const { windows, positioned, riders } = laneSliceWindows(fleet);
  assert.equal(positioned, 1500);
  assert.equal(riders, 3);
  assert.equal(windows.length, 3);
  for (const r of ["OWN-UNPOSITIONED", "MARKET-HEARD", "NO-FIX"]) {
    assert.ok(windows[0].some((f) => f.name === r), `${r} rides slice 0`);
    assert.ok(!windows[1].some((f) => f.name === r) && !windows[2].some((f) => f.name === r), `${r} is never duplicated later`);
  }
  assert.deepEqual(
    [...windows.flat().map((f) => f.name)].sort(),
    [...fleet.map((f) => f.name)].sort(),
    "the union of the windows IS the whole fleet — the fold's cut is dead",
  );
});

test("partition note: the window is named by its rows — and no 're-rank on the next run' claim survives anywhere in the lane", () => {
  const n0 = laneSliceNote({ lane_slice: 0, total_slices: 3, window: LANE_INPUT_FOLD, positioned: 1548, riders: 371 });
  assert.ok(n0.includes("slice 0 of 3") && n0.includes("rows 1–700 of 1,548"), "rows A–B of F positioned swept");
  assert.ok(n0.includes("371 own-book/heard/unpositioned") && n0.includes("ride slice 0 always"), "the riders are named on slice 0");
  const n1 = laneSliceNote({ lane_slice: 1, total_slices: 3, window: LANE_INPUT_FOLD, positioned: 1548, riders: 371 });
  assert.ok(n1.includes("rows 701–1,400 of 1,548") && !n1.includes("ride slice 0"), "a later window names only its rows");
  assert.ok(n1.includes("every window gets a slice, nothing is cut"), "the doctrine line");
  const lane = read("../lib/engine/matching/lane-run.ts");
  assert.ok(!lane.includes("re-rank on the next run"), "the provably-false promise is dead — in notes AND in comments");
  assert.ok(!lane.includes("laneInputFold"), "the fold function itself is gone");
});

/* ── 1b. the slice's persistence (a recording fake db — the qa-loop3 pattern) */

type Row = Record<string, unknown>;
/** a minimal recording supabase fake: the two tables the slicer touches,
 *  an op-order log, and the applied-write semantics the helper chains on */
function recDb(seed: { runs?: Row[]; candidates?: Row[] } = {}) {
  const ops: string[] = [];
  const tables: { matching_runs: Row[]; matching_candidates: Row[] } = {
    matching_runs: (seed.runs ?? []).map((r) => ({ ...r })),
    matching_candidates: (seed.candidates ?? []).map((r) => ({ ...r })),
  };
  let runSeq = 0;
  const client = {
    from(table: "matching_runs" | "matching_candidates") {
      const rows = tables[table];
      const filters: ((r: Row) => boolean)[] = [];
      let pendingSet: Row | null = null;
      let pendingOp: "update" | "delete" | null = null;
      let inserted: Row[] = [];
      const apply = () => rows.filter((r) => filters.every((f) => f(r)));
      const b: Record<string, (...args: never[]) => unknown> = {};
      b.select = () => b;
      b.eq = (c: string, v: unknown) => { filters.push((r) => r[c] === v); return b; };
      b.in = (c: string, vs: unknown[]) => { filters.push((r) => (vs as unknown[]).includes(r[c])); return b; };
      b.not = () => b;
      b.order = () => b;
      b.limit = () => b;
      b.insert = (p: unknown) => {
        inserted = (Array.isArray(p) ? p : [p]).map((r) => ({ ...(r as Row) }));
        for (const r of inserted) {
          if (table === "matching_runs" && r.id == null) r.id = `run-${++runSeq}`;
          rows.push(r);
        }
        ops.push(`${table}:insert`);
        return b;
      };
      b.update = (p: unknown) => { pendingSet = p as Row; pendingOp = "update"; return b; };
      b.delete = () => { pendingOp = "delete"; return b; };
      b.maybeSingle = () => Promise.resolve({ data: apply()[0] ?? null, error: null });
      b.single = () => Promise.resolve({ data: inserted[0] ?? apply()[0] ?? null, error: null });
      b.then = (ok: (v: unknown) => unknown) => {
        if (pendingOp === "update" && pendingSet) {
          for (const r of apply()) Object.assign(r, pendingSet);
          ops.push(`${table}:update`);
        } else if (pendingOp === "delete") {
          const kill = new Set(apply());
          for (let i = rows.length - 1; i >= 0; i--) if (kill.has(rows[i])) rows.splice(i, 1);
          ops.push(`${table}:delete`);
        }
        return Promise.resolve({ data: null, error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, tables, ops };
}

const SUMMARY = (n: number): LaneSliceSummary => ({ candidates: n, unresolved: 1, spec_in: 700, spec_out: 690, laycan_in: 690, laycan_out: 680 });

function sliceInput(over: Partial<LaneSlicePersistInput>): LaneSlicePersistInput {
  return {
    tenant_id: "t1",
    cargo_order_id: "o1",
    lane_slice: 0,
    total_slices: 3,
    window: LANE_INPUT_FOLD,
    fleet_rows: 1548,
    positioned: 1177,
    riders: 371,
    run_id: null,
    mint: {
      requirement: { lane: "x40" },
      graph_version: "navore-tonnage-lane/x40",
      stages: {
        band: { min_dwt: 62000, max_dwt: 75000 },
        headlines: ["price slicing: composing, slice 0 of 3"],
        status: "composing",
        unresolved: [],
        unpriced: [],
        reslices: ["circle read: 1,548 hull(s)"],
        notes: ["a note"],
      },
    },
    append: {
      dropped: [],
      unresolved: [{ name: "HULL-A", reason: "no AIS fix and nothing heard", cause: "no_position" }],
      unpriced: [{ name: "HULL-U", imo: 3009, dwt: 63000, free_at: "2026-08-10", note: "below the pricing fold" }],
      reslice_note: "price slice 0 of 3 (golden-QA loop 4): rows 1–700 of 1,177 positioned swept hulls",
      summary: SUMMARY(2),
    },
    finalize: false,
    final_headlines: ["the final slice's own headlines"],
    candidates: [
      { tenant_id: "t1", imo: 3001, name: "HULL-A", score: 0.9 },
      { tenant_id: "t1", imo: 3002, name: "HULL-B", score: 0.8 },
    ],
    window_imos: [3001, 3002],
    ...over,
  };
}

test("slice 0 mints the run row BEFORE its candidates (the 0014 FK order) with slicing.completed 0, then the merge marks the slice done", async () => {
  const db = recDb();
  const out = await persistLaneSlice(db.client as never, sliceInput({}));
  assert.equal(out.action, "minted");
  const runInsertAt = db.ops.indexOf("matching_runs:insert");
  const candInsertAt = db.ops.indexOf("matching_candidates:insert");
  assert.ok(runInsertAt >= 0 && candInsertAt > runInsertAt, "the run row exists before any candidate FKs to it (0014)");
  assert.equal(db.ops[0], "matching_runs:insert", "the mint is the first write of the run");
  // the minted row carried the slicing block with completed: 0 at insert
  // time; the merge then recorded slice 0 (per-slice by index, completed 1)
  const stages = db.tables.matching_runs[0].stages as Record<string, unknown>;
  const slicing = stages.slicing as { window: number; total_slices: number; completed: number; per_slice: unknown[]; positioned: number; riders: number };
  assert.equal(slicing.window, 700);
  assert.equal(slicing.total_slices, 3);
  assert.equal(slicing.completed, 1, "slice 0's merge bumped the count after its candidates landed");
  assert.equal(slicing.per_slice.length, 1, "the summary rides by slice index");
  assert.equal(slicing.positioned, 1177);
  assert.equal(stages.status, "composing", "mid-chain the row never claims completeness");
  assert.deepEqual(
    (stages.unresolved as { name: string }[]).map((u) => u.name),
    ["HULL-A"],
    "slice 0's unresolved entries landed via the merge, not the insert",
  );
  assert.deepEqual(db.tables.matching_candidates.map((c) => c.run_id), [out.run_id, out.run_id], "the candidates FK the minted run");
});

test("a chained slice inserts against the carried run_id — never a second run — delete-before-insert, then the stages merge appends and bumps", async () => {
  const db = recDb({
    runs: [{
      id: "run-1", tenant_id: "t1", cargo_order_id: "o1",
      stages: {
        headlines: ["price slicing: composing, slice 0 of 3"], status: "composing", notes: ["a note"],
        unresolved: [{ name: "HULL-A", reason: "no AIS fix and nothing heard", cause: "no_position" }],
        unpriced: [], reslices: ["circle read: 1,548 hull(s)", "price slice 0 of 3 ..."],
        slicing: { window: 700, total_slices: 3, completed: 1, per_slice: [SUMMARY(2)] },
      },
    }],
  });
  const out = await persistLaneSlice(db.client as never, sliceInput({
    lane_slice: 1,
    run_id: "run-1",
    candidates: [{ tenant_id: "t1", imo: 3003, name: "HULL-C", score: 0.7 }],
    window_imos: [3003],
    append: {
      dropped: [],
      unresolved: [{ name: "HULL-C2", reason: "uncertain trim", cause: "trim_unresolvable" }],
      unpriced: [],
      reslice_note: "price slice 1 of 3 (golden-QA loop 4): rows 701–1,400 of 1,548",
      summary: SUMMARY(1),
    },
  }));
  assert.equal(out.action, "attached");
  assert.equal(out.run_id, "run-1");
  assert.ok(!db.ops.includes("matching_runs:insert"), "a chained slice never mints a second run row");
  const delAt = db.ops.indexOf("matching_candidates:delete");
  const insAt = db.ops.indexOf("matching_candidates:insert");
  assert.ok(delAt >= 0 && insAt > delAt, "the window's candidates die before the insert — a refire never doubles");
  assert.ok(db.ops.indexOf("matching_runs:update") > insAt, "the stages merge lands after the candidates");
  assert.deepEqual(db.tables.matching_candidates.map((c) => `${c.run_id}:${c.name}`), ["run-1:HULL-C"], "the slice's rows against the carried run");
  const stages = db.tables.matching_runs[0].stages as Record<string, unknown>;
  const slicing = stages.slicing as { completed: number; per_slice: unknown[] };
  assert.equal(slicing.completed, 2, "the bump");
  assert.equal(slicing.per_slice.length, 2);
  assert.deepEqual(
    (stages.unresolved as { name: string }[]).map((u) => u.name),
    ["HULL-A", "HULL-C2"],
    "the slice's unresolved entries append to the run row's ledger",
  );
  assert.ok((stages.reslices as string[]).some((r) => r.includes("slice 1 of 3")), "the reslice log records the slice");
  assert.equal(stages.status, "composing", "still mid-chain — no completeness claim");
});

test("the final slice finalizes: status complete, 'all N slices composed', totals from the per-slice summaries", async () => {
  const db = recDb({
    runs: [{
      id: "run-1", tenant_id: "t1", cargo_order_id: "o1",
      stages: {
        headlines: ["price slicing: composing, slice 0 of 3"], status: "composing", notes: ["a note"],
        unresolved: [], unpriced: [], reslices: [],
        slicing: { window: 700, total_slices: 3, completed: 2, per_slice: [SUMMARY(2), SUMMARY(1)] },
      },
    }],
  });
  const out = await persistLaneSlice(db.client as never, sliceInput({
    lane_slice: 2,
    run_id: "run-1",
    finalize: true,
    candidates: [{ tenant_id: "t1", imo: 3004, name: "HULL-D", score: 0.6 }],
    window_imos: [3004],
    append: { unresolved: [], unpriced: [], dropped: [], reslice_note: "price slice 2 of 3", summary: SUMMARY(1) },
  }));
  assert.ok(out.completion_note != null && out.completion_note.includes("all 3 slices composed"), "the completion line");
  assert.ok(out.completion_note.includes("4 candidate(s)"), "the totals are the SUM of the per-slice summaries (2+1+1)");
  const stages = db.tables.matching_runs[0].stages as Record<string, unknown>;
  assert.equal(stages.status, "complete");
  const slicing = stages.slicing as { completed: number };
  assert.equal(slicing.completed, 3, "every slice done");
  const headlines = stages.headlines as string[];
  assert.ok(!headlines.some((h) => h.includes("composing")), "the mid-chain composing line is overwritten");
  assert.ok(headlines.some((h) => h.includes("all 3 slices composed") && h.includes("nothing was cut")), "the full picture");
  assert.ok((stages.notes as string[]).some((n) => n.includes("all 3 slices composed")), "the note rides too");
});

test("refire idempotency: a resurrected slice deletes its window's candidates first — no doubles, and the other windows' rows survive", async () => {
  const db = recDb({
    runs: [{
      id: "run-1", tenant_id: "t1", cargo_order_id: "o1",
      stages: {
        headlines: [], status: "composing", notes: [], unresolved: [], unpriced: [], reslices: [],
        // per_slice[1] ABSENT — the first attempt died after its candidate
        // insert but before the merge (the exact watchdog-resurrection shape)
        slicing: { window: 700, total_slices: 3, completed: 1, per_slice: [SUMMARY(2)] },
      },
    }],
    candidates: [
      { run_id: "run-1", tenant_id: "t1", imo: 3001, name: "HULL-A" },      // slice 0's — must survive
      { run_id: "run-1", tenant_id: "t1", imo: 3003, name: "HULL-C-STALE" }, // slice 1's partial write — must die
    ],
  });
  const out = await persistLaneSlice(db.client as never, sliceInput({
    lane_slice: 1,
    run_id: "run-1",
    candidates: [{ tenant_id: "t1", imo: 3003, name: "HULL-C", score: 0.7 }],
    window_imos: [3003],
  }));
  assert.equal(out.action, "attached");
  const names = db.tables.matching_candidates.map((c) => c.name).sort();
  assert.deepEqual(names, ["HULL-A", "HULL-C"], "the window's stale row died, slice 0's row survived, no doubles");
  const slicing = (db.tables.matching_runs[0].stages as Record<string, unknown>).slicing as { completed: number };
  assert.equal(slicing.completed, 2, "the merge landed exactly once");
});

test("refire idempotency: an already-merged slice is a ledger no-op (the per-slice summary by index IS the done marker)", async () => {
  const db = recDb({
    runs: [{
      id: "run-1", tenant_id: "t1", cargo_order_id: "o1",
      stages: {
        headlines: [], status: "composing", notes: [], unresolved: [], unpriced: [], reslices: [],
        slicing: { window: 700, total_slices: 3, completed: 2, per_slice: [SUMMARY(2), SUMMARY(1)] },
      },
    }],
    candidates: [{ run_id: "run-1", tenant_id: "t1", imo: 3003, name: "HULL-C" }],
  });
  const out = await persistLaneSlice(db.client as never, sliceInput({
    lane_slice: 1,
    run_id: "run-1",
    candidates: [{ tenant_id: "t1", imo: 3003, name: "HULL-C-AGAIN", score: 0.7 }],
    window_imos: [3003],
  }));
  assert.equal(out.already, true, "the refire sees its own done marker");
  assert.equal(out.completed, 2);
  assert.ok(!db.ops.some((o) => o.startsWith("matching_candidates")), "no delete, no insert — the ledger is untouched");
  assert.deepEqual(db.tables.matching_candidates.map((c) => c.name), ["HULL-C"]);
});

test("slice 0 with a carried run_id REWRITES the run (update, never a second insert) after deleting the whole run's candidates", async () => {
  const db = recDb({
    runs: [{ id: "run-1", tenant_id: "t1", cargo_order_id: "o1", stages: { headlines: ["stale"], status: "composing", unresolved: [], reslices: [], slicing: { window: 700, total_slices: 3, completed: 1, per_slice: [SUMMARY(2)] } } }],
    candidates: [
      { run_id: "run-1", tenant_id: "t1", imo: 3001, name: "OLD-A" },
      { run_id: "run-1", tenant_id: "t1", imo: 3003, name: "OLD-C" },
    ],
  });
  const out = await persistLaneSlice(db.client as never, sliceInput({ run_id: "run-1" }));
  assert.equal(out.action, "rewrote");
  assert.equal(out.run_id, "run-1", "the SAME run — never a second insert");
  assert.equal(db.tables.matching_runs.length, 1);
  assert.ok(!db.ops.includes("matching_runs:insert"), "update, not insert");
  const names = db.tables.matching_candidates.map((c) => c.name).sort();
  assert.deepEqual(names, ["HULL-A", "HULL-B"], "the whole run's stale candidates died — the rewrite recomposes from slice 0");
});

test("mergeSliceStages is refire-safe: the same slice applied twice changes nothing (dedupe + set-by-index)", () => {
  const prev: Record<string, unknown> = {
    headlines: ["h"], status: "composing", notes: ["n0"],
    unresolved: [{ name: "A", reason: "r", cause: "no_position" }],
    unpriced: [{ name: "U" }],
    dropped: [{ name: "D0", stage: "spec", reason: "gear" }],
    reslices: ["slice 0 note"],
    slicing: { window: 700, total_slices: 3, completed: 1, per_slice: [SUMMARY(2)] },
  };
  const m = {
    unresolved: [{ name: "B", reason: "r2", cause: "trim_unresolvable" }],
    unpriced: [{ name: "V" }],
    dropped: [{ name: "GOLDEN-1", stage: "laycan", reason: "ETA past cancelling" }],
    reslice_note: "slice 1 note",
    summary: SUMMARY(1),
    finalize: null,
  };
  const once = mergeSliceStages(prev, 1, m);
  const twice = mergeSliceStages(once as Record<string, unknown>, 1, m);
  assert.deepEqual(twice, once, "a refired merge is a fixed point");
  // loop 5: the funnel/gate drops survive to the run row, deduped on refire
  assert.deepEqual(
    (once.dropped as { name: string; stage: string }[]).map((d) => d.name),
    ["D0", "GOLDEN-1"],
    "every drop persists with stage + reason — never a count-only graveyard",
  );
  const slicing = once.slicing as { completed: number; per_slice: unknown[] };
  assert.equal(slicing.completed, 2);
  assert.equal(slicing.per_slice.length, 2, "the summary is SET by index, never pushed");
  assert.equal((once.unresolved as unknown[]).length, 2, "appended exactly once");
  assert.equal(once.status, "composing", "no finalize — no completeness claim");
  const fin = mergeSliceStages(once, 2, { unresolved: [], unpriced: [], dropped: [], reslice_note: "slice 2 note", summary: SUMMARY(3), finalize: { headlines: ["full picture"], status: "complete", note: "all 3 slices composed" } });
  assert.equal(fin.status, "complete");
  assert.deepEqual(fin.headlines, ["full picture"], "the final slice overwrites the headlines");
  assert.deepEqual(fin.notes, ["n0", "all 3 slices composed"], "and appends the completion note");
});

/* ── 1c. the chain wiring (source pins, the qa-loop2/3 doctrine) ─────────── */

test("wiring pins: the route takes lane_slice + run_id; the dispatch threads them; the fires ride the final slice only", () => {
  const route = read("../app/api/workers/tonnage-lane/route.ts");
  assert.ok(route.includes("lane_slice: z.number().int().min(0).max(12).optional()"), "the 0-based window, bounded by the MAX guard");
  assert.ok(route.includes("run_id: z.string().uuid().optional()"), "the chain-carried run id");

  const lane = read("../lib/engine/matching/lane-run.ts");
  // the SAME dispatch/intent machinery the enrich chain rides
  assert.ok(lane.includes('next === "price" && nextDepth > 0 ? { lane_slice: nextDepth }'), "the slice cursor rides the dispatch payload as the depth");
  assert.ok(lane.includes('next === "price" && runId != null ? { run_id: runId }'), "the run id rides with it — a chained slice always carries one");
  assert.ok(lane.includes('dispatchPhase("price", laneSlice + 1, undefined, runId)'), "the self-chain, the enrich pattern exactly");
  // the mid-chain 202 returns BEFORE any end-of-run fire
  const chainAt = lane.indexOf("phase_completed: `price[");
  assert.ok(chainAt > 0, "the mid-chain 202 exists");
  assert.ok(chainAt < lane.indexOf('"/api/workers/ais"'), "the ais-verify fire is unreachable from a mid-chain slice");
  assert.ok(chainAt < lane.indexOf('recordHandoff("done", 0)'), "a mid-chain slice never marks the chain done");
  assert.ok(chainAt < lane.indexOf('fireSignatureMineAims('), "the X48.2 aims ride the final slice only");
  assert.ok(lane.includes("persist && isFinalSlice && runId"), "the fires gate on the final slice");
  // the partition feeds the evidence tail — the spend bound is the window
  assert.ok(lane.includes("laneSliceWindows(fleet)"), "the deterministic partition");
  assert.ok(lane.includes("pool(laneFleet.filter"), "the dwell walk pays only the slice's window");
  assert.ok(lane.includes("laneFleet.filter((f) => f.imo != null && f.position?.lat != null"), "the ballast prefetch too");
});

/* ── 2. the transit marks carry coordinates ─────────────────────────────── */

test("waypoint coords: the seven transit marks map to their coordinates (the BAM TRITON class)", () => {
  const expected: Record<string, { lat: number; lon: number }> = {
    skaw: { lat: 57.72, lon: 10.59 }, skagen: { lat: 57.72, lon: 10.59 },
    dardanelles: { lat: 40.02, lon: 26.40 }, canakkale: { lat: 40.02, lon: 26.40 },
    bosphorus: { lat: 41.12, lon: 29.08 }, istanbul: { lat: 41.12, lon: 29.08 },
    suez: { lat: 30.50, lon: 32.35 }, "suez canal": { lat: 30.50, lon: 32.35 }, gosuez: { lat: 30.50, lon: 32.35 }, egsuz: { lat: 30.50, lon: 32.35 },
    gibraltar: { lat: 35.95, lon: -5.75 }, gigib: { lat: 35.95, lon: -5.75 },
    "las palmas": { lat: 28.15, lon: -15.41 }, eslpa: { lat: 28.15, lon: -15.41 },
    singapore: { lat: 1.25, lon: 103.85 }, sgsin: { lat: 1.25, lon: 103.85 },
  };
  for (const [name, coords] of Object.entries(expected)) {
    assert.deepEqual(WAYPOINT_PORTS.get(name), coords, `${name} carries its transit coordinates`);
  }
  assert.equal(WAYPOINT_PORTS.size, 16, "the loop-2 membership is intact — a map now, not a bare set");
  assert.equal(waypointCoordsFor("SKAW ROADS")?.lat, 57.72, "the contains-match rides too (the isWaypoint convention)");
  assert.equal(waypointCoordsFor("TRIESTE"), null, "a real voyage end is not a mark (X46.3)");
});

const NOW = "2026-08-03T00:00:00.000Z";

function testEnv(over: Partial<LaneEnv> = {}): LaneEnv {
  return {
    now: new Date(NOW),
    routeNm: (a, b) => routeBetween(a as PortRef, b as PortRef).distance_nm,
    resolvePort: (t) => {
      const k = t.trim().toUpperCase();
      return ["TRISK", "GIGIB", "BRIGI", "BRSSZ", "NLRTM"].includes(k) ? k : null;
    },
    classHire: () => ({ hire_usd_day: 17200, basis: "test hire (assumed)" }),
    bunkerPrice: () => ({ usd: 620, basis: "test bunker" }),
    indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 17000, basis: "test index (assumed)" }),
    warRisk: () => ({ usd: 0, basis: "test: no war risk" }),
    portCosts: () => ({ usd: 50000, basis: "test ports" }),
    riskZone: () => ({ level: 3, note: "test: disch is a rated risk zone" }),
    ...over,
  };
}

/** the Skaw is ~350 nm from the Rotterdam load — the re-entrant read's home */
const SKAW_ORDER: LaneOrder = {
  qty_mt: 61000, tolerance: null, option_direction: null,
  stowage_factor: 0.55, commodity: "clinker",
  load_port: "NLRTM", disch_port: "TRISK",
  laycan_from: "2026-08-05", laycan_to: "2026-08-30",
  freight_idea_usd_mt: 22,
};

/** BAM TRITON's shape, but WITH her draught: ballast trim, underway, "SKAW" */
const BALLAST_SKAW: LaneFleetRow = {
  imo: 9000060, name: "BAM-TRITON-BALLAST", dwt: 63800, built_year: 2012, confidence: 0.8,
  position: { lat: 56.0, lon: 9.5, status: "underway", draught_m: 7.6, destination_text: "SKAW", course_deg: 40 },
};

test("waypoint coords: a SKAW-bound BALLAST hull reads re-entrancy THROUGH the mark — open AT the mark, ETA fix→mark on the grid", async () => {
  const r = await runTonnageLane(SKAW_ORDER, [BALLAST_SKAW], testEnv({ routeNm: () => 180 }));
  assert.equal(r.unresolved.find((x) => x.name === "BAM-TRITON-BALLAST"), undefined,
    "she leaves the quarantine — the mark's coordinates make her re-entrant open position computable");
  const c = [...r.candidates, ...r.unpriced].find((x) => x.name === "BAM-TRITON-BALLAST");
  assert.ok(c, "aboard, never silently absent");
  assert.equal(c.re_entrant, true, "the re-entrant read (X40.5b.4)");
  assert.ok(
    c.flags.some((f) => f.includes("carries coordinates") && f.includes("open AT the mark (57.72/10.59)") && f.includes("180 nm")),
    `the coords read is named on the row, got: ${c.flags.find((f) => f.includes("waypoint transit"))}`,
  );
});

test("waypoint coords: the fix→mark leg falls back to the sea-route cache CACHE-ONLY when the grid is blind (the loop-3 pattern)", async () => {
  const calls: { from: unknown; to: unknown }[] = [];
  const env = testEnv({
    routeNm: () => { throw new Error("off the baked raster — the grid is blind (the test's mark leg)"); },
    seaRouteCacheNm: async (from, to) => {
      calls.push({ from, to });
      return { nm: 240, basis: "sea route 240 nm — vendor-routed, cached (bought once, ever)" };
    },
  });
  const r = await runTonnageLane(SKAW_ORDER, [BALLAST_SKAW], env);
  const c = [...r.candidates, ...r.unpriced].find((x) => x.name === "BAM-TRITON-BALLAST");
  assert.ok(c, "aboard over the cached leg");
  assert.equal(c.re_entrant, true);
  assert.ok(
    c.flags.some((f) => f.includes("vendor-routed, cached") && f.includes("the grid is blind")),
    "the cache basis rides the flag, named",
  );
  assert.deepEqual(calls[0], { from: { lat: 56.0, lon: 9.5 }, to: { lat: 57.72, lon: 10.59 } },
    "the cache ask is fix → mark coordinates — the enrich prefetch buys the same shape");
});

test("waypoint coords: a hull with NO computable leg stays loudly unresolved, exactly as before the map", async () => {
  const env = testEnv({
    routeNm: () => { throw new Error("off the baked raster"); },
    seaRouteCacheNm: async () => null, // the prefetch has not bought this leg
  });
  const r = await runTonnageLane(SKAW_ORDER, [BALLAST_SKAW], env);
  const u = r.unresolved.find((x) => x.name === "BAM-TRITON-BALLAST");
  assert.equal(u?.cause, "discharge_port_unresolved", "the pre-map behavior stands when nothing computes");
  assert.ok(u?.reason.includes('waypoint destination "skaw" carries no routable port and her re-entrancy is unconfirmed'),
    "today's exact quarantine text — loud, never silent");
  assert.equal([...r.candidates, ...r.unpriced].length, 0, "never a blank-scored candidate (X40.5b.2)");
});

test("waypoint coords: an UNKNOWN-trim hull keeps the quarantine — the coords path is the ballast read, never a trim bypass (the loop-2 pin stands)", async () => {
  const noDraught: LaneFleetRow = {
    imo: 9000061, name: "SKAW-NO-DRAUGHT", dwt: 63800, built_year: 2012, confidence: 0.8,
    position: { lat: 56.0, lon: 9.5, status: "underway", draught_m: null, destination_text: "SKAW", course_deg: 40 },
  };
  const r = await runTonnageLane(SKAW_ORDER, [noDraught], testEnv({ routeNm: () => 180 }));
  const u = r.unresolved.find((x) => x.name === "SKAW-NO-DRAUGHT");
  assert.ok(u, "BAM TRITON's own shape — no draught reading — stays loud");
  assert.ok(u.reason.includes("carries no routable port and her re-entrancy is unconfirmed"),
    "a missing draught is the pro-poll's job, not a reason to guess her story (X40.6b.1 stands)");
});

test("waypoint wiring: the map's consumers read membership, the lane iterates KEYS", () => {
  const x40 = read("../lib/engine/matching/x40-lane.ts");
  assert.ok(x40.includes("[...WAYPOINT_PORTS.keys()]"), "the contains-match iterates the map's keys, never its entries");
  assert.ok(x40.includes("waypointCoordsFor(destTextRaw)"), "the mark's coordinates feed the re-entrant read");
  assert.ok(x40.includes('trim === "ballast"'), "the coords path is gated on ballast trim");
});
