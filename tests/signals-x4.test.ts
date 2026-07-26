/**
 * Signals & timing v2 (Market-Execution-SOW X4) — the acceptance pins:
 *  (a) the same observation set with/without time weights produces DIFFERENT
 *      levels (pins X4.1's weighting);
 *  (b) a synthetic nego sequence converging upward flips nego_lead positive
 *      (pins X4.2's direction+spread);
 *  plus pressure, momentum, and the verdict grammar's honesty rules.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { partialPool, timeDecayWeight, DEFAULT_POOL, type RateObservation } from "../lib/engine/signals/model";
import { computeNegoLead } from "../lib/signals/nego-lead";
import { pressureRatio, pressureNote } from "../lib/signals/market-plane-feeds";
import { weightedMomentum, assembleVerdict, FLIP_MIN_THRESHOLD_PCT } from "../lib/signals/verdict";
import { decomposeImpact } from "../lib/engine/signals/model";

const NOW = new Date("2026-07-26T00:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

/* ─── X4.1: time-weighted pooling ─── */

test("X4.1 pin: identical observation set, different levels with time weights (the '90-day-old fixture' defect is dead)", () => {
  const mk = (rate: number, ageD: number, w: number): RateObservation => ({ cell_id: "c1", basin_id: "b1", rate, at: daysAgo(ageD), weight: w });
  // eight recent fixtures at 30, five 90-day-old fixtures at 20 — enough
  // recent mass to clear the (correctly weight-aware) minN floor
  const flat = [...Array(8)].map(() => mk(30, 1, 1)).concat([...Array(5)].map(() => mk(20, 90, 1)));
  const tauH = 96;
  const timed = flat.map((o) => ({ ...o, weight: (o.weight ?? 1) * timeDecayWeight(o.at, NOW, tauH) }));

  const flatEst = partialPool("c1", flat, DEFAULT_POOL);
  const timedEst = partialPool("c1", timed, DEFAULT_POOL);
  assert.equal(flatEst.basis, "cell");
  assert.equal(timedEst.basis, "cell");
  assert.ok(flatEst.level! < 27, `flat pooling should sit near the 20/30 mix (~26), got ${flatEst.level}`);
  assert.ok(timedEst.level! > flatEst.level! + 2, `time weights must pull the level toward the recent 30s (${timedEst.level} vs ${flatEst.level})`);
  // and the floor is honest about it: the ancient fixtures contribute ~nothing
  assert.ok(timedEst.n_cell < 7, `90-day-old fixtures at τ=96h should weigh ~0 (effective n=${timedEst.n_cell})`);
});

test("X4.1: the decay itself — halves at τ, ~zero at 10τ, future-dated never negative", () => {
  const at = daysAgo(4); // 96h at τ=96
  assert.ok(Math.abs(timeDecayWeight(at, NOW, 96) - 0.5) < 0.01);
  assert.ok(timeDecayWeight(daysAgo(40), NOW, 96) < 0.001);
  assert.equal(timeDecayWeight("2099-01-01", NOW, 96), 1);
  assert.equal(timeDecayWeight("garbage", NOW, 96), 1);
});

/* ─── X4.2: the nego-lead indicator ─── */

test("X4.2 pin: a counter sequence converging UPWARD flips the lead positive", () => {
  const lead = computeNegoLead(
    [
      { value: 30.0, at: daysAgo(3) },
      { value: 30.5, at: daysAgo(2) },
      { value: 31.0, at: daysAgo(0.2) },
    ],
    { value: 29.0, at: daysAgo(5) },
  );
  assert.equal(lead.direction, "up");
  assert.equal(lead.last_counter, 31.0);
  assert.equal(lead.spread, 2.0);
  assert.ok(lead.spread_pct! > 6);
});

test("X4.2: downward and flat sequences read correctly; empty is honest", () => {
  const down = computeNegoLead([{ value: 31, at: daysAgo(2) }, { value: 30, at: daysAgo(1) }], { value: 30.5, at: daysAgo(4) });
  assert.equal(down.direction, "down");
  assert.ok(down.spread! < 0);
  const flat = computeNegoLead([{ value: 30, at: daysAgo(2) }, { value: 30.1, at: daysAgo(1) }], null);
  assert.equal(flat.direction, "flat");
  assert.equal(flat.spread, null, "no last done → no spread, never invented");
  const empty = computeNegoLead([], null);
  assert.equal(empty.direction, "none");
  assert.equal(empty.last_counter, null);
});

/* ─── X4.3: pressure ratio ─── */

test("X4.3: ratio over the released plane; zero supply is null, small n says so", () => {
  assert.equal(pressureRatio(6, 3), 2);
  assert.equal(pressureRatio(3, 0), null);
  assert.ok(pressureNote(2, 3).includes("direction, not a forecast"));
  assert.ok(!pressureNote(20, 15).includes("direction, not a forecast"));
});

/* ─── X4.4: momentum + verdict grammar ─── */

test("X4.4: weighted momentum reads a rising week, a flat week, and refuses thin data", () => {
  const rising = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ at: daysAgo(6 - d), level: 20 + d * 0.2 }));
  const m = weightedMomentum(rising, NOW, 96);
  assert.ok(m.slope_pct_week != null && m.slope_pct_week > 3, `rising series should read strongly positive, got ${m.slope_pct_week}`);
  const flat = weightedMomentum([0, 1, 2, 3].map((d) => ({ at: daysAgo(3 - d), level: 20 })), NOW, 96);
  assert.ok(Math.abs(flat.slope_pct_week!) < 0.01);
  const thin = weightedMomentum([{ at: daysAgo(1), level: 20 }, { at: daysAgo(0), level: 21 }], NOW, 96);
  assert.equal(thin.slope_pct_week, null, "two points are not a trend");
});

test("X4.4: direction and stance per seat; the floor case is direction-only honesty", () => {
  const base = {
    cell_id: "c1",
    level: { value: 24, sigma: 1.2, basis: "cell" as const, note: "n=8" },
    nego_lead: null,
    pressure: null,
    event_risk: null,
    hit_rate: null,
    now: NOW,
  };
  const rising = assembleVerdict({ ...base, momentum: { slope_pct_week: 3.2, band_pct: 1.0 }, pressure: { ratio: 2, cargoes: 10, tonnage: 5, note: "" } }, "charterer");
  assert.equal(rising.direction, "rising");
  assert.ok(rising.stance.includes("fix sooner"));
  const owner = assembleVerdict({ ...base, momentum: { slope_pct_week: 3.2, band_pct: 1.0 } }, "owner");
  assert.ok(owner.stance.includes("hold"));
  const floor = assembleVerdict({ ...base, momentum: null, pressure: null }, "charterer");
  assert.equal(floor.direction, "flat");
  assert.ok(floor.stance.includes("below the evidence floor"));
});

test("X4.4: flip threshold has a floor; forward is null-with-procurement; hit rate quotes only at n>=3", () => {
  const v = assembleVerdict({
    cell_id: "c1",
    level: { value: 24, sigma: 1, basis: "cell", note: "" },
    momentum: { slope_pct_week: 0.5, band_pct: 0.4 }, // calm cell: 2×band < floor
    nego_lead: null,
    pressure: null,
    event_risk: { severity_sum: 2, topics: ["war-risk JWC"] },
    hit_rate: { hits: 12, n: 17 },
    now: NOW,
  });
  assert.equal(v.flip_condition!.threshold_pct, FLIP_MIN_THRESHOLD_PCT);
  assert.equal(v.flip_condition!.reference_level, 24);
  assert.equal(v.forward, null);
  assert.ok(v.forward_note.includes("procurement"));
  assert.equal(v.hit_rate!.note, "this cell's calls: 12/17 inside band — quote it or don't make the claim");
  assert.ok(v.event_risk.note.includes("severity 2"));

  const thin = assembleVerdict({
    cell_id: "c1", level: { value: null, sigma: null, basis: "none", note: "" },
    momentum: null, nego_lead: null, pressure: null, event_risk: null,
    hit_rate: { hits: 2, n: 2 }, now: NOW,
  });
  assert.equal(thin.hit_rate, null, "n<3 is not a quotable record");
  assert.equal(thin.flip_condition, null, "no level → no trip wire");
});

test("favors is objective: a rate rise favors owners from BOTH seats (the seat-relative inversion is dead)", () => {
  const est = { cell_id: "c1", basin_id: "b1", level: 25, sigma: 1, n_cell: 8, n_basin: 20, basis: "cell" as const, note: "" };
  const v = { cargo_qty_mt: 45000, fuel_mt: 1000, days: 30, cell_id: "c1" };
  const delta = [{ id: "x", label: "cell +5%", delta: 5, unit: "pct_cell_rate" as const, source: "t" }];
  for (const seat of ["charterer", "owner"] as const) {
    const d = decomposeImpact(v, est, delta, seat);
    assert.equal(d.lines[0].favors, "owner", `seat=${seat} must not flip the answer`);
  }
  const down = decomposeImpact(v, est, [{ ...delta[0], delta: -5 }], "owner");
  assert.equal(down.lines[0].favors, "charterer");
});

test("zero cargoes is EVIDENCE, not silence: pressure ratio 0 scores bearish and never reads 'below the floor'", () => {
  const v = assembleVerdict({
    cell_id: "c1",
    level: { value: 24, sigma: 1, basis: "cell", note: "" },
    momentum: null,
    nego_lead: null,
    pressure: { ratio: 0, cargoes: 0, tonnage: 8, note: "" },
    event_risk: null,
    hit_rate: null,
    now: NOW,
  }, "charterer");
  assert.notEqual(v.stance, "no timing edge — below the evidence floor, direction only");
  assert.equal(v.direction, "falling", "0 cargoes vs 8 ships is the most bearish readable point");
});

test("weightedMomentum refuses garbage τ (a negative half-life is not a trend)", () => {
  const m = weightedMomentum([{ at: daysAgo(1), level: 20 }, { at: daysAgo(0), level: 21 }, { at: daysAgo(2), level: 19 }], NOW, -96);
  assert.equal(m.slope_pct_week, null);
});
