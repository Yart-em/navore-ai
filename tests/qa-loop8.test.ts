/**
 * golden-QA loop 8 (2026-08-25 — the FINAL loop-3 fix; the live autopsy of
 * run b2a70106, order 2495ce57 — Novorossiysk→Bizerte wheat, SPOT). The
 * defect, measured live: 35 of 37 missing golden hulls were NOWHERE in the
 * run — not in the fleet at all. Their newest vessel_positions fixes sat
 * 20+ days old (the golden was ranked 2026-08-11/13 on then-fresh data;
 * those hulls stopped broadcasting or were never re-polled), outside the
 * circle read's 14-day window (CIRCLE_READ_WINDOW_H), and the blindness is
 * CIRCULAR: a hull that is never a candidate is never re-polled by the ais
 * verifier (it fires on the run's candidates), so dark hulls stayed dark
 * FOREVER — RAZONI-class hulls the desk ranked sat invisible.
 *
 * The fix is freshness recovery — the "discovery is not judgment" doctrine
 * applied to staleness: a dark hull isn't dropped, she's RE-ILLUMINATED.
 *
 *   1. THE STALE COHORT (selectRelightCohort): registry-known hulls (never
 *      invented) that WOULD be in the circle's capture set on their last
 *      known position but whose newest fix is older than the window — PLUS
 *      registry-known hulls with no position row at all. Band-fit dwt
 *      first, then nearest to the load on the last known position.
 *   2. THE RELIGHT POLL: the cohort rides the SAME pro-poll machinery
 *      (proPollBudgeted → runAisBatch at pro tier; the answer writes
 *      vessel_positions fresh through the worker's own write path) on the
 *      pro-poll window's REMAINDER — the shared budget leaves the enrich
 *      slice's wall-clock exactly as built, and a thin visible market (the
 *      defect's own shape) leaves the window nearly whole.
 *   3. THE VENDOR-DARK ANSWER: a hull the vendor can't see (no current
 *      transmission) is a NAMED miss (vendorDarkMisses), counted, and
 *      rides the SAME answered_empty chain set as the pro-poll's — never
 *      re-asked this run; a later run may re-ask (she may have come back).
 *   4. THE SLIDE RULE, named: a hull relit past the run stays OUT of THIS
 *      board — her fix lands fresh for the NEXT run's circle read; a fresh
 *      position is never faked into the current compose.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CIRCLE_READ_WINDOW_H,
  proPollBudgeted,
  relightAskSet,
  selectRelightCohort,
  vendorDarkMisses,
  type RelightCohortEntry,
} from "../lib/engine/matching/lane-run";
import { inCaptureSet, type CaptureCircle } from "../lib/ais/isochrone";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const DAY = 86_400_000;
const NOW = new Date("2026-08-25T00:00:00.000Z"); // the live run's date
const NOW_MS = NOW.getTime();
const NOVO = { lat: 44.72, lon: 37.77 }; // the live order's load port
/** the legacy radial shape — 500 nm of the Black Sea and its approaches */
const CIRCLES: CaptureCircle[] = [{ ...NOVO, radius_nm: 500, basin: null }];
const BAND = { bandMinDwt: 62000, edgeCeilingDwt: 75000 }; // the live Supramax/Ultramax stem's shape

const daysAgo = (d: number) => new Date(NOW_MS - d * DAY).toISOString();

/* ── 1. the stale cohort: who enters, who never does ──────────────────── */

/** the autopsy's shapes: two dark band-fit hulls (near/far), one never
 *  positioned, one out-of-band, and the four exclusion classes */
const STALE_FIXES = new Map<number, { lat: number; lon: number; observed_at: string }>([
  [1, { lat: 43.0, lon: 34.0, observed_at: daysAgo(21) }],   // DARK-NEAR — in-capture, 21 d old: THE defect's hull
  [2, { lat: 42.5, lon: 33.5, observed_at: daysAgo(25) }],   // DARK-FAR — in-capture, 25 d old, farther from the load
  [4, { lat: 43.0, lon: 34.0, observed_at: daysAgo(20) }],   // OUT-OF-BAND-DARK — in-capture, 20 d old, 30k dwt
  [5, { lat: 43.0, lon: 34.0, observed_at: daysAgo(5) }],    // IN-WINDOW — the 14 d window still sees her
  [6, { lat: 36.0, lon: 20.0, observed_at: daysAgo(20) }],   // OUT-OF-CAPTURE — her last known water is the central Med
  [7, { lat: 43.0, lon: 34.0, observed_at: daysAgo(20) }],   // LIVE — stale history rows, but this run's sweep has her fresh
  [8, { lat: 43.0, lon: 34.0, observed_at: daysAgo(20) }],   // OWN-BOOK — already heard, the pro-poll's own skip
  [9, { lat: 43.0, lon: 34.0, observed_at: daysAgo(30) }],   // GHOST — a fix row for a hull the registry NEVER knew
]);
const REGISTRY = new Map<number, { name: string | null; dwt: number | null }>([
  [1, { name: "DARK-NEAR", dwt: 64000 }],
  [2, { name: "DARK-FAR", dwt: 64000 }],
  [3, { name: "NEVER-POLLED", dwt: 63000 }],  // a vessels row, NO position row at all
  [4, { name: "OUT-OF-BAND-DARK", dwt: 30000 }],
  [5, { name: "IN-WINDOW", dwt: 64000 }],
  [6, { name: "OUT-OF-CAPTURE", dwt: 64000 }],
  [7, { name: "LIVE", dwt: 64000 }],
  [8, { name: "OWN-BOOK", dwt: 64000 }],
  // 9 is nowhere — the registry never knew her
]);
const OPTS = {
  center: NOVO,
  circles: CIRCLES,
  ...BAND,
  liveImos: new Set([7]),
  skipImos: new Set([8]),
  now: NOW_MS,
};

test("loop 8 stale cohort: a stale in-capture fix ENTERS — an in-window hull, an out-of-capture fix, a live hull and an own-book hull never do; a hull unknown to the registry NEVER enters (never invent)", () => {
  const cohort = selectRelightCohort(STALE_FIXES, REGISTRY, OPTS);
  assert.deepEqual(cohort.map((c) => c.imo), [1, 2, 3, 4],
    "band-fit dwt first (nearest to the load on the last known position inside), the never-positioned behind them, the out-of-band dark hull last");
  const near = cohort[0];
  assert.equal(near.dark, "stale_fix");
  assert.equal(near.fixAgeH, 21 * 24, "the fix's AGE rides the entry");
  assert.equal(near.bandFit, true);
  assert.ok(near.nm > 0 && cohort[1].nm > near.nm, "nearest-first on the last known position");
  const neverPolled = cohort[2];
  assert.equal(neverPolled.dark, "no_position", "a registry row with no position row enters — the never re-polled hull");
  assert.equal(neverPolled.fixAgeH, null);
  assert.equal(neverPolled.nm, Number.POSITIVE_INFINITY, "no position to order by — behind every positioned band-fit hull");
  assert.equal(cohort[3].bandFit, false, "band-fit is the PRIORITY key, never the gate — she still enters, last");
  // the exclusions, each named by absence
  for (const [imo, why] of [[5, "in-window (the window still sees her)"], [6, "out-of-capture on the last known fix"], [7, "live this run"], [8, "own-book/heard"], [9, "unknown to the registry"]] as const) {
    assert.ok(!cohort.some((c) => c.imo === imo), `IMO ${imo} never enters — ${why}`);
  }
  assert.ok(!cohort.some((c) => c.name.startsWith("IMO 9")), "a hull is never invented — not even a stub name");
  // the capture test runs against the stored fix REGARDLESS of age — the
  // 21-day-old fix is judged by the same inCaptureSet the circle read uses
  assert.ok(inCaptureSet(CIRCLES, 43.0, 34.0) && !inCaptureSet(CIRCLES, 36.0, 20.0), "the capture authority is the circle read's own");
  // the cohort is bounded per slice at the pro-poll cohort's own cap
  const capped = selectRelightCohort(STALE_FIXES, REGISTRY, { ...OPTS, fold: 2 });
  assert.deepEqual(capped.map((c) => c.imo), [1, 2], "the fold caps the cohort, band-fit nearest first");
});

test("loop 8 stale cohort: the double guard on in-window — age alone excludes, and liveImos excludes even with stale history rows", () => {
  // IMO 5's staleFixes row is 5 d old (a caller bug the pure predicate must
  // survive: the read is window-excluded in SQL, the age is re-judged here)
  const byAge = selectRelightCohort(STALE_FIXES, REGISTRY, { ...OPTS, liveImos: new Set() });
  assert.ok(!byAge.some((c) => c.imo === 5), "an in-window AGE never enters — the predicate re-judges, never trusts the read");
  assert.ok(byAge.some((c) => c.imo === 7), "without the live set her stale history rows would admit her — the live guard is what keeps this run's swept hulls out");
});

/* ── 2. the relight write — the mechanism, pinned ─────────────────────── */

test("loop 8 relight write: the vendor's answer lands a FRESH vessel_positions row through the worker's own write path — and the NEXT run's circle read includes her", async () => {
  const staleFixes = new Map(STALE_FIXES); // THIS run's read snapshot
  // the vessel_positions table, simulated at the worker's write contract:
  // the pro batch's fix upserts with the vendor's OWN observed_at (0074's
  // row shape; conditional draught/destination — never an erase)
  const stored = new Map<number, { lat: number; lon: number; observed_at: string }>();
  for (const imo of [1, 2]) stored.set(imo, { ...staleFixes.get(imo)! });
  const registry = new Map([...REGISTRY.entries()].filter(([i]) => i === 1 || i === 2));
  const cohort = selectRelightCohort(staleFixes, registry, OPTS);
  assert.deepEqual(cohort.map((c) => c.imo), [1, 2], "both dark hulls are the cohort");
  const r = await proPollBudgeted(relightAskSet(cohort, new Set()).ask, {
    budgetMs: 60_000, chunk: 32,
    poll: async (imos) => {
      // runAisBatch reduced to its contract: the vendor sees both hulls now;
      // every answered fix lands a FRESH row and answered_imos says who
      for (const imo of imos) stored.set(imo, { lat: 43.1, lon: 34.2, observed_at: new Date(NOW_MS).toISOString() });
      return { fixes: imos.length, errors: [], answered_empty: vendorDarkMisses(imos, new Set(imos)) };
    },
  });
  assert.equal(r.asked, 2);
  assert.equal(r.answered, 2, "both RELIT");
  assert.equal(r.answered_empty, 0, "no vendor-dark misses");
  // the mechanism, pinned: the relit row sits INSIDE the circle read's window…
  const windowStart = NOW_MS - CIRCLE_READ_WINDOW_H * 3600_000;
  for (const imo of [1, 2]) {
    assert.ok(Date.parse(stored.get(imo)!.observed_at) >= windowStart,
      `IMO ${imo}'s relit fix is fresh — inside the ${CIRCLE_READ_WINDOW_H / 24} d window the next run's circle read consumes`);
  }
  // …so the NEXT run assembles her LIVE (her stale history rows persist —
  // the live fix, not their deletion, is what saves her) and the dark
  // cohort never selects her again
  const nextRun = selectRelightCohort(staleFixes, registry, { ...OPTS, liveImos: new Set([1, 2, 7]) });
  assert.equal(nextRun.length, 0, "relit → live next run: the relight healed the circular blindness");
  // THE SLIDE RULE at the mechanism level: the poll never touched THIS
  // run's assembly inputs — the same-run re-selection still reads her dark
  const sameRun = selectRelightCohort(staleFixes, registry, OPTS);
  assert.deepEqual(sameRun.map((c) => c.imo), [1, 2],
    "she stays OUT of THIS board — her fix lands fresh for the NEXT run, never faked into the current compose");
});

/* ── 3. the vendor-dark answer — named, counted, never re-asked ───────── */

test("loop 8 vendor-dark: no current transmission is a NAMED miss, counted into the chain's answered_empty set, never re-asked this run — a later run may re-ask", async () => {
  const registry = new Map([...REGISTRY.entries()].filter(([i]) => i === 1 || i === 2));
  const cohort = selectRelightCohort(STALE_FIXES, registry, OPTS);
  const newlyDark: number[] = [];
  const r = await proPollBudgeted(relightAskSet(cohort, new Set()).ask, {
    budgetMs: 60_000, chunk: 32,
    poll: async (imos) => {
      // the worker's pro batch: IMO 1 returns NO fix — the vendor can't see
      // her (no current transmission); IMO 2 answers
      const answeredImos = imos.filter((i) => i !== 1);
      const dark = vendorDarkMisses(imos, new Set(answeredImos));
      newlyDark.push(...dark);
      return { fixes: answeredImos.length, errors: [], answered_empty: dark };
    },
  });
  assert.equal(r.asked, 2);
  assert.equal(r.answered, 1, "only IMO 2 relit");
  assert.equal(r.answered_empty, 1, "the no-transmission miss is COUNTED through the answered_empty seam");
  assert.deepEqual(newlyDark, [1], "…and NAMED by imo — the vendor-misses note reads it");
  // the next slice of THIS chain: she rides the set, never re-asked
  const { ask, excluded } = relightAskSet(cohort, new Set(newlyDark));
  assert.deepEqual(ask.map((c) => c.imo), [2], "never re-asked this chain — re-asking re-buys the SAME darkness");
  assert.deepEqual(excluded.map((c) => c.imo), [1], "the exclusion is returned for the count — visible, never silent");
  // a fresh RUN (the set starts empty at phase "start") re-asks her — she
  // may have come back on; the exclusion is per-run ONLY
  assert.deepEqual(relightAskSet(cohort, new Set()).ask.map((c) => c.imo), [1, 2], "the exclusion never leaks across runs");
});

/* ── 4. the budget/deferral honesty ───────────────────────────────────── */

test("loop 8 budget honesty: an exhausted shared-window remainder asks nothing, DEFERS everything, and NAMES the re-queue", async () => {
  const ask: RelightCohortEntry[] = Array.from({ length: 3 }, (_, i) => ({
    imo: 200 + i, name: `DARK-${i}`, nm: i, dark: "stale_fix" as const, fixAgeH: 500 + i, bandFit: true,
  }));
  let polls = 0;
  const none = await proPollBudgeted(ask, { budgetMs: 0, chunk: 2, poll: async () => { polls++; return { fixes: 2, errors: [] }; } });
  assert.equal(polls, 0, "the pro-poll ate the whole shared window — nothing starts");
  assert.equal(none.asked, 0);
  assert.equal(none.deferred, 3);
  assert.deepEqual(none.deferredNames, ["DARK-0", "DARK-1", "DARK-2"],
    "every deferred dark hull is named — she re-enters next slice by re-derivation (still dark, still in-capture), the chain's `next` drives");
  // the relight cohort's shape rides the SAME driver — the widened ask type
  // is structural: the driver only ever read imo and name
  const off = await proPollBudgeted(ask, { budgetMs: 60_000, chunk: 2, poll: async () => ({ fixes: 0, errors: [], not_configured: true }) });
  assert.equal(off.not_configured, true);
  assert.equal(off.asked, 0, "a dead vendor layer bought nothing — no re-queue (the pro-poll doctrine)");
});

/* ── 5. the wiring pins (the qa-loop source-pin doctrine) ─────────────── */

test("loop 8 wiring: the relight rides the worker's own batch inside enrich on the shared window; the slide rule, the deferrals and the cohort ride the phase response; the worker names who answered, pro-only; no route, no cron", () => {
  const lane = read("../lib/engine/matching/lane-run.ts");
  const worker = read("../lib/ais/worker.ts");

  // the cohort + the ask set + the dark-miss arithmetic are the lane's own pure machinery
  assert.ok(lane.includes("selectRelightCohort(staleFixes, registry"), "the stale cohort is selected from the stale-fix read + the registry");
  assert.ok(lane.includes("never invent a hull"), "registry-known ONLY — a hull is never invented");
  assert.ok(lane.includes("relightAskSet(cohort, answeredEmptyPrior)"), "the vendor-dark exclusion rides the SAME chain set as the pro-poll's answered_empty");
  assert.ok(lane.includes("vendorDarkMisses(imos,"), "the no-transmission misses are computed, not inferred");

  // the SAME pro-poll machinery — the worker's own pro batch, exactly twice now
  assert.equal((lane.match(/runAisBatch\(aisProvider/g) ?? []).length, 2,
    "the relight rides runAisBatch exactly like the pro-poll — no second polling implementation");
  // the SHARED window: the pro-poll's remainder — the enrich slice's wall-clock is exactly as built
  assert.ok(lane.includes("PRO_POLL_BUDGET_MS - proPollSpentMs"), "the relight budget is the pro-poll window's remainder (shared, never adjacent spend)");
  // enrich-only: the relight sits ahead of the price phase's vendor-free zone
  const relightAt = lane.indexOf("THE DARK-HULL RELIGHT. 35 of 37");
  const priceZoneAt = lane.indexOf("PRICE NEVER POLLS THE");
  assert.ok(relightAt > 0, "the relight stage exists");
  assert.ok(priceZoneAt > relightAt, "the relight is an enrich-phase spend; price stays vendor-free (X44.13b)");

  // the slide rule, named on the note
  assert.ok(lane.includes("the SLIDE RULE: a relit hull stays OUT of THIS board"), "the note says the relit hull's fix lands for the NEXT run");
  assert.ok(lane.includes("never fake a fresh position into the current compose"), "…and why");
  // the deferral honesty + the cohort report ride the phase response
  assert.ok(lane.includes("routePrefetchDeferred + relightDeferred"), "a relight backlog keeps the chain slicing (the `next` contract)");
  assert.ok(lane.includes("relight: relightDeferred"), "the deferral count rides `deferred` like the other cohorts");
  assert.ok(lane.includes("relight: relightNote"), "the note rides the phase response");
  assert.ok(lane.includes("relight_cohort: relightCohortSize"), "the whole-cohort size is reported");
  assert.ok(lane.includes("relight_top: relightTop"), "the top names, bounded-40 like the other cohorts");
  assert.ok(lane.includes("the shared window ran out — never asked, re-queued next slice"), "deferrals re-queue through the chain's next contract");

  // the worker names WHO answered — pro batches only, the answered_empty
  // doctrine's own guard (the cron's claim-derived path never carries it)
  const proBlockAt = worker.indexOf("if (opts.pro) {");
  assert.ok(proBlockAt > 0 && worker.indexOf("stats.answered_imos = fixes.map") > proBlockAt,
    "answered_imos rides the pro-only block");
  assert.ok(worker.includes("onConflict: \"imo,ts\""), "the worker's own write path (the upsert) is untouched — the relight's writes ride it");

  // no new worker route, no cron: the relight is lane-internal, the loop drives it through `next`
  const crons = (JSON.parse(read("../vercel.json")) as { crons: { path: string }[] }).crons;
  assert.ok(!crons.some((c) => c.path.includes("relight")), "no cron — the relight rides the lane's own enrich chain");
});
