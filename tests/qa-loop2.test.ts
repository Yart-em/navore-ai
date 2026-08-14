/**
 * golden-QA loop 2 (2026-08-13) — the three autopsy fixes from the LIVE
 * Novo→Bizerte tonnage lane (run 15cb7eaf-a785-486f-b2d6-37fec3502aef, tenant
 * 997f5ebd, order efae3ea4 — 20/71 golden hulls aboard, 7 dropped, 0 gained):
 *
 *   1. THE LANE-INPUT FOLD was stale at 600 — its 681 s measurement predates
 *      the attachLanes pooling + provider-chunk-32 fix (64e347e). 1,000 now,
 *      and the fold note NAMES the cut rows (bounded at 40) instead of
 *      claiming to. [golden-QA loop 4: the fold became the price-phase
 *      WINDOW — the tests below pin the partition semantics; the "re-rank
 *      on the next run" claim was provably false and is dead.]
 *   2. SKAW/SKAGEN join WAYPOINT_PORTS — the Baltic↔North Sea cape is
 *      X47.D.33(c)'s own example transit mark; BAM TRITON unresolved as
 *      discharge_port_unresolved on destination "SKAW" because the set never
 *      carried it.
 *   3. THE ENRICH PHASE PRO-POLLS THE LANE COHORT — the run's unresolved
 *      ledger was all golden hulls and all starvation (discharge_timing_
 *      unverifiable ×8, no_destination_not_idle ×5, every one a stored AIS
 *      row missing draught/status/destination). The enrich phase buys the
 *      pro-carried fields for exactly the cohort price composes, through the
 *      ais worker's own batch — price stays vendor-free (X44.13b).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LANE_INPUT_FOLD, laneSliceWindows, laneSliceNote, selectProPollCohort, proPollBudgeted,
  type LaneSliceRow, type ProPollCohortEntry,
} from "../lib/engine/matching/lane-run";
import { WAYPOINT_PORTS } from "../lib/engine/matching/x40-config";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/* ── 1. the lane-input fold → the loop-4 WINDOW partition ───────────────── */

test("fold: LANE_INPUT_FOLD is 700 — 1,000 died at the 800 s ceiling (2026-08-13, no stage stamp), 600 fit", () => {
  assert.equal(LANE_INPUT_FOLD, 700, "~1,550 lane inputs exceeded the 800 s platform ceiling; 700 is now the per-slice WINDOW of the price-phase slicer (golden-QA loop 4) — every window gets a slice, nothing is cut");
});

test("fold → window: a fleet over the window PARTITIONS — own-book/heard/unpositioned ride slice 0, the union of windows is the whole set, nothing is cut", () => {
  const fleet: LaneSliceRow[] = [];
  // 1,100 positioned swept hulls (imos ascending by construction)
  for (let i = 0; i < 1100; i++) {
    fleet.push({ imo: 9100000 + i, name: `HULL-${String(i).padStart(4, "0")}`, position: { lat: 44.6 + (i + 1) * 0.01, lon: 37.9 } });
  }
  // own-book/heard rows never window — unpositioned or pool-sourced
  fleet.push({ name: "OWN-BOOK-1", position: null });
  fleet.push({ name: "HEARD-1", position: null, pool_source: "own" });
  const { windows, positioned, riders } = laneSliceWindows(fleet);
  assert.equal(windows.length, 2, "1,100 positioned over a 700 window = 2 slices");
  assert.equal(positioned, 1100);
  assert.equal(riders, 2);
  assert.equal(windows[0].length, 700 + 2, "slice 0: the first window + every rider");
  assert.equal(windows[1].length, 400, "slice 1: the remainder — a WINDOW, not a cut");
  assert.ok(windows[0].some((f) => f.name === "OWN-BOOK-1") && windows[0].some((f) => f.name === "HEARD-1"), "heard tonnage rides slice 0 always");
  assert.ok(!windows[1].some((f) => f.name === "OWN-BOOK-1"), "never duplicated onto a later slice");
  assert.ok(windows[0].some((f) => f.name === "HULL-0000") && windows[1].some((f) => f.name === "HULL-0700"), "the 701st positioned hull gets her own slice");
  const union = new Set(windows.flat().map((f) => f.name));
  assert.equal(union.size, fleet.length, "the union of the windows IS the whole set — nothing silently absent");
  // the note's language: no remainder claim, no "re-rank on the next run"
  const note = laneSliceNote({ lane_slice: 0, total_slices: 2, window: LANE_INPUT_FOLD, positioned, riders });
  assert.ok(note.includes("slice 0 of 2") && note.includes("rows 1–700 of 1,100"), "the window is named by its rows");
  assert.ok(note.includes("every window gets a slice, nothing is cut"), "the doctrine line");
  assert.ok(!note.includes("re-rank"), "the re-rank claim was provably false across four runs — it is dead");
});

test("fold → window: a fleet at or under the window is a single slice", () => {
  const fleet: LaneSliceRow[] = Array.from({ length: 700 }, (_, i) => ({
    imo: 9200000 + i, name: `H${i}`, position: { lat: 44.6 + (i + 1) * 0.01, lon: 37.9 },
  }));
  const { windows, positioned, riders } = laneSliceWindows(fleet);
  assert.equal(windows.length, 1, "one window, one slice — the run persists exactly as before");
  assert.equal(windows[0].length, 700);
  assert.equal(positioned, 700);
  assert.equal(riders, 0);
});

/* ── 2. the Skaw is a transit waypoint ──────────────────────────────────── */

test("waypoint: skaw + skagen are in WAYPOINT_PORTS (lowercase, the set's own convention)", () => {
  assert.ok(WAYPOINT_PORTS.has("skaw"), "BAM TRITON's broadcast destination is a set member");
  assert.ok(WAYPOINT_PORTS.has("skagen"), "and the port town's own name with it");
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

const CLINKER: LaneOrder = {
  qty_mt: 61000, tolerance: null, option_direction: null,
  stowage_factor: 0.55, commodity: "clinker",
  load_port: "BRSSZ", disch_port: "NLRTM",
  laycan_from: "2026-08-05", laycan_to: "2026-08-16",
  freight_idea_usd_mt: 22,
};

test("waypoint: the BAM TRITON shape — a bare fix bound SKAW reads the waypoint look-through, never 'does not resolve to a port'", async () => {
  // run 15cb7eaf's unresolved: no draught, underway, destination "SKAW" —
  // before the fix: discharge_port_unresolved; after: the look-through names
  // the transit mark (her voyage end lies beyond it)
  const fleet: LaneFleetRow[] = [
    { imo: 9000050, name: "SKAW-BOUND", dwt: 63800, built_year: 2012, confidence: 0.8,
      position: { lat: 56.0, lon: 9.5, status: "underway", draught_m: null, destination_text: "SKAW", course_deg: 40 } },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  const u = r.unresolved.find((x) => x.name === "SKAW-BOUND");
  assert.ok(u, "she is still loud, never silently absent");
  assert.ok(u.reason.includes("waypoint"), `the Skaw reads as a transit mark: ${u.reason}`);
  assert.ok(!u.reason.includes("does not resolve to a port"), "never the discharge_port_unresolved reading again");
});

test("waypoint: a destination RESOLVED to the Skaw mark is looked THROUGH as waypoint_transit — x40-lane's X47.D.33(c) rung only fires for set members", async () => {
  // the code-shaped broadcast ("ROADS" → the desk's SKAW mark): the raw-text
  // rung does not token-match, the resolved mark is in the set — the
  // employed-passage branch ends in the waypoint_transit cause, never a
  // discharge-port failure
  const fleet: LaneFleetRow[] = [
    { imo: 9000051, name: "SKAW-CODED", dwt: 64000, built_year: 2014, confidence: 0.8,
      position: { lat: 57.2, lon: 10.5, status: "underway", draught_m: null, destination_text: "ROADS", course_deg: 30 } },
  ];
  const env = testEnv({
    resolvePort: (t) => {
      const k = t.trim().toUpperCase();
      if (k === "ROADS") return "SKAW";
      return ["TRISK", "GIGIB", "BRIGI", "BRSSZ", "NLRTM"].includes(k) ? k : null;
    },
  });
  const r = await runTonnageLane(CLINKER, fleet, env);
  const u = r.unresolved.find((x) => x.name === "SKAW-CODED");
  assert.equal(u?.cause, "waypoint_transit", `the resolved mark is looked THROUGH, got: ${u?.cause ?? "no unresolved row"}`);
  assert.ok(u?.reason.includes("looked THROUGH"), "the reason names the look-through doctrine");
  assert.equal(r.candidates.length, 0, "no free_at is invented at the mark");
});

/* ── 3. the enrich phase's cohort pro-poll ──────────────────────────────── */

test("pro-poll cohort: band survivors (in-band + EDGE), positioned, swept-only — missing-fields first, nearest-first", () => {
  const center = { lat: 44.6, lon: 37.9 };
  // the circle read's shape: latest fix per swept hull
  const fixes = new Map<number, { lat: number; lon: number; draught_m: number | null; destination_text: string | null }>([
    [1, { lat: 44.68, lon: 37.98, draught_m: null, destination_text: null }],   // missing both, near
    [2, { lat: 44.63, lon: 37.93, draught_m: 12.1, destination_text: "TRISK" }], // field-complete — behind every missing-fields hull
    [3, { lat: 44.62, lon: 37.92, draught_m: null, destination_text: "SKAW" }],  // missing draught, nearest
    [4, { lat: 45.1, lon: 38.4, draught_m: null, destination_text: null }],      // missing both, farthest
    [5, { lat: 44.68, lon: 37.98, draught_m: null, destination_text: null }],    // own-book — already heard, skipped
    [6, { lat: 44.68, lon: 37.98, draught_m: null, destination_text: null }],    // under the band — S3's drop, skipped
    [7, { lat: 44.75, lon: 38.05, draught_m: null, destination_text: null }],    // the EDGE cohort (over the cohort cap, under the part-loader ceiling) — kept
    [8, { lat: 44.68, lon: 37.98, draught_m: null, destination_text: null }],    // unsized — a vendor miss named at S3, skipped
    [10, { lat: 44.68, lon: 37.98, draught_m: null, destination_text: null }],   // beyond the EDGE ceiling, skipped
  ]);
  const sized = new Map<number, { name: string | null; dwt: number | null }>([
    [1, { name: "A", dwt: 64000 }], [2, { name: "B", dwt: 64000 }], [3, { name: "C", dwt: 63000 }],
    [4, { name: "D", dwt: 66000 }], [5, { name: "OWN", dwt: 64000 }], [6, { name: "SMALL", dwt: 30000 }],
    [7, { name: "EDGE", dwt: 72000 }], [8, { name: "UNSIZED", dwt: null }], [10, { name: "HUGE", dwt: 80000 }],
    [9, { name: "HEARD-ONLY", dwt: 64000 }], // sized but no swept fix — unpositioned, never in the cohort
  ]);
  const cohort = selectProPollCohort(fixes, sized, {
    center, bandMinDwt: 62000, edgeCeilingDwt: 75000, skipImos: new Set([5]),
  });
  assert.deepEqual(cohort.map((c) => c.imo), [3, 1, 7, 4, 2],
    "missing draught/destination first (nearest-first inside), then the field-complete — EDGE kept, own-book/out-of-band/unsized/unpositioned skipped");
  assert.deepEqual(cohort[0].missing, ["draught"], "the missing fields ride the entry");
  assert.deepEqual(cohort[1].missing, ["draught", "destination"]);
  assert.deepEqual(cohort[4].missing, [], "field-complete hulls are in the fold set but last in line");
  // the fold cap is the cohort's ceiling — the SAME set the lane-input fold sees
  const capped = selectProPollCohort(fixes, sized, { center, bandMinDwt: 62000, edgeCeilingDwt: 75000, skipImos: new Set([5]), fold: 2 });
  assert.deepEqual(capped.map((c) => c.imo), [3, 1], "the cohort is capped at the fold, nearest of the missing first");
});

test("pro-poll budget: an exhausted slice DEFERS and NAMES, never silently stops", async () => {
  const ask: ProPollCohortEntry[] = Array.from({ length: 5 }, (_, i) => ({
    imo: 100 + i, name: `H${i}`, nm: i, missing: ["draught"],
  }));
  // a zero budget asks nothing and defers everything, named
  let polls = 0;
  const none = await proPollBudgeted(ask, { budgetMs: 0, chunk: 2, poll: async () => { polls++; return { fixes: 2, errors: [] }; } });
  assert.equal(polls, 0, "no budget — nothing is asked");
  assert.equal(none.asked, 0);
  assert.equal(none.deferred, 5);
  assert.deepEqual(none.deferredNames, ["H0", "H1", "H2", "H3", "H4"], "every deferred hull is named — the re-queue's own list");
  // a partial budget spends from the front and stops STARTING at the deadline
  const realNow = Date.now;
  try {
    let t = 1_000;
    Date.now = () => t;
    const r = await proPollBudgeted(ask, {
      budgetMs: 100, chunk: 2,
      poll: async () => { t += 60; return { fixes: 2, errors: [] }; }, // each 2-imo slice costs 60 ms of fake clock
    });
    assert.equal(r.asked, 4, "two slices fit the budget — the third never starts");
    assert.equal(r.answered, 4);
    assert.equal(r.deferred, 1);
    assert.deepEqual(r.deferredNames, ["H4"], "the unstarted tail is named, re-queued next slice");
  } finally {
    Date.now = realNow;
  }
  // an unconfigured AIS layer is loud, and nothing it 'asked' counts as bought
  const off = await proPollBudgeted(ask, { budgetMs: 60_000, chunk: 2, poll: async () => ({ fixes: 0, errors: [], not_configured: true }) });
  assert.equal(off.not_configured, true);
  assert.equal(off.asked, 0, "a dead vendor layer bought nothing — the whole cohort re-queues");
  assert.equal(off.deferred, 5);
});

test("pro-poll idempotency: a hull the poll answered this run is never re-asked", async () => {
  const center = { lat: 44.6, lon: 37.9 };
  const fixes = new Map<number, { lat: number; lon: number; draught_m: number | null; destination_text: string | null }>([
    [1, { lat: 44.68, lon: 37.98, draught_m: null, destination_text: null }],
    [2, { lat: 44.75, lon: 38.05, draught_m: null, destination_text: null }],
  ]);
  const sized = new Map<number, { name: string | null; dwt: number | null }>([
    [1, { name: "P1", dwt: 64000 }], [2, { name: "P2", dwt: 64000 }],
  ]);
  const args = { center, bandMinDwt: 62000, edgeCeilingDwt: 75000 };
  const ask1 = selectProPollCohort(fixes, sized, args).filter((c) => c.missing.length > 0);
  assert.deepEqual(ask1.map((c) => c.imo), [1, 2], "both bare-fix hulls are asked first slice");
  const r = await proPollBudgeted(ask1, {
    budgetMs: 60_000,
    poll: async (imos) => {
      // the worker's write path, simulated: fresh fields land on the stored fix
      for (const imo of imos) {
        const f = fixes.get(imo)!;
        fixes.set(imo, { ...f, draught_m: 9.6, destination_text: "TRISK" });
      }
      return { fixes: imos.length, errors: [] };
    },
  });
  assert.equal(r.deferred, 0, "the budget covered the ask set");
  // the NEXT slice's circle read sees the written-through fields — the same
  // selection finds nothing left to ask
  const ask2 = selectProPollCohort(fixes, sized, args).filter((c) => c.missing.length > 0);
  assert.equal(ask2.length, 0, "polled-and-answered hulls leave the ask set — never re-polled within the run");
});

test("pro-poll wiring: enrich-only in the lane, pro tier in the worker, price stays vendor-free (source pins)", () => {
  const lane = read("../lib/engine/matching/lane-run.ts");
  assert.ok(lane.includes("PRO-POLL THE LANE COHORT (enrich phase ONLY — price never calls a"), "the stage declares its phase boundary");
  const pollAt = lane.indexOf("runAisBatch(aisProvider");
  assert.ok(pollAt > 0, "the cohort rides the ais worker's own batch — no second polling implementation");
  const priceZoneAt = lane.indexOf("PRICE NEVER POLLS THE");
  assert.ok(priceZoneAt > pollAt, "the only vendor batch call sits in the enrich phase, ahead of the price phase's vendor-free zone");
  assert.ok(lane.includes("no vendor call in this phase"), "the price phase's vendor-free note stands (X44.13b)");
  assert.ok(lane.includes("pro_poll: proPollNote"), "the counts ride the phase response");
  const worker = read("../lib/ais/worker.ts");
  assert.ok(worker.includes("opts.pro ? { pro: true } : undefined"), "the explicit cohort polls at PRO tier — draught/destination/ETA are pro-only fields");
  assert.ok(worker.includes("!proIncluded && !opts.pro"), "a fleet just polled at pro tier gets no double top-up (the X22a doctrine)");
});
