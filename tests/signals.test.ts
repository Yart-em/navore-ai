/**
 * Signals engine v0 — tests (SOW F7 honesty rules are the tests).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { decomposeImpact, partialPool, DEFAULT_POOL } from "../lib/engine/signals/model";
import type { RateObservation, SignalDelta, VoyageProfile } from "../lib/engine/signals/model";

const obs = (cell: string, basin: string, rates: number[]): RateObservation[] =>
  rates.map((rate, i) => ({ cell_id: cell, basin_id: basin, rate, at: `2026-0${(i % 9) + 1}-15` }));

test("a data-rich cell stands on its own estimate", () => {
  const o = [...obs("USG->NWE", "atlantic", [24, 25, 25.5, 26, 24.5, 25, 26.5, 25.5]), ...obs("ECSA->NWE", "atlantic", [30, 31, 29, 30.5, 31.5, 30, 29.5, 30.2])];
  const e = partialPool("USG->NWE", o);
  assert.equal(e.basis, "cell");
  assert.ok(e.level != null && e.level > 24.5 && e.level < 26.5, `level ${e.level}`);
  assert.match(e.note, /cell-level model/);
});

test("a thin cell is shrunk toward the basin and says so", () => {
  const o = [...obs("USG->NWE", "atlantic", [28]), ...obs("ECSA->NWE", "atlantic", [30, 31, 29, 30.5, 31.5, 30, 29.5, 30.2, 29.8, 30.4])];
  const e = partialPool("USG->NWE", o);
  assert.equal(e.basis, "basin");
  assert.ok(e.level != null && Math.abs(e.level - 30.1) < 0.5, `inherited basin level ${e.level}`);
  assert.match(e.note, /basin-level model, limited cell history/);
});

test("below the basin floor there is no estimate at all", () => {
  const o = [...obs("USG->NWE", "atlantic", [28]), ...obs("ECSA->NWE", "atlantic", [30, 31])];
  const e = partialPool("USG->NWE", o);
  assert.equal(e.basis, "none");
  assert.equal(e.level, null);
  assert.match(e.note, /insufficient history/);
});

test("pooling pulls the cell estimate toward the basin by its thinness", () => {
  const rich = [...obs("C", "B", Array(DEFAULT_POOL.minN).fill(20)), ...obs("D", "B", [30, 30, 30, 30, 30, 30, 30, 30, 30, 30])];
  const e = partialPool("C", rich);
  // n=5 at mean 20, basin mean (5·20 + 10·30)/15 = 26.67, k=8:
  assert.ok(e.level! > 20 && e.level! < 30, `level ${e.level}`);
  const basinMean = (5 * 20 + 10 * 30) / 15;
  const expected = (5 * 20 + 8 * basinMean) / 13;
  assert.ok(Math.abs(e.level! - expected) < 0.01, `${e.level} vs ${expected}`);
});

const voyage: VoyageProfile = { cargo_qty_mt: 50000, fuel_mt: 800, days: 30, cell_id: "USG->NWE" };
const richEstimate = partialPool("USG->NWE", [
  ...obs("USG->NWE", "atlantic", [25, 25, 25, 25, 25, 25]),
  ...obs("ECSA->NWE", "atlantic", [25, 25, 25, 25, 25, 25]),
]);

test("impact decomposition: each signal becomes Δ$/mt on THIS voyage", () => {
  const deltas: SignalDelta[] = [
    { id: "bunker", label: "VLSFO +$10", delta: 10, unit: "usd_per_mt_fuel", source: "test" },
    { id: "cell", label: "cell +2%", delta: 2, unit: "pct_cell_rate", source: "test" },
    { id: "da", label: "DA +$40k", delta: 40000, unit: "usd_flat", source: "test" },
  ];
  const d = decomposeImpact(voyage, richEstimate, deltas, "charterer");
  const [bunker, cell, da] = d.lines;
  assert.ok(Math.abs(bunker.delta_usd_mt! - (10 * 800) / 50000) < 1e-9); // +$0.16/mt
  assert.ok(Math.abs(cell.delta_usd_mt! - 0.02 * 25) < 0.1, `${cell.delta_usd_mt}`); // ≈ +$0.50/mt
  assert.ok(Math.abs(da.delta_usd_mt! - 40000 / 50000) < 1e-9); // +$0.80/mt
  for (const l of d.lines) assert.equal(l.favors, "owner", "cost up favors the owner from the charterer's seat");
  assert.ok(Math.abs(d.net_usd_mt! - (0.16 + 0.5 + 0.8)) < 0.1, `net ${d.net_usd_mt}`);
  assert.ok(d.net_sigma_usd_mt! > 0);
});

test("below the evidence floor: direction only, never a fabricated number", () => {
  const thin = partialPool("USG->NWE", [...obs("USG->NWE", "atlantic", [25]), ...obs("ECSA->NWE", "atlantic", [26, 27])]);
  const d = decomposeImpact(voyage, thin, [{ id: "bunker", label: "VLSFO +$10", delta: 10, unit: "usd_per_mt_fuel", source: "test" }]);
  assert.equal(d.net_usd_mt, null);
  assert.equal(d.lines[0].delta_usd_mt, null);
  assert.equal(d.lines[0].qualitative, "raises cost");
  assert.match(d.basis_note, /insufficient history/);
});

test("sigma bands net out as the root-sum-square of the lines", () => {
  const deltas: SignalDelta[] = [
    { id: "a", label: "a", delta: 10, unit: "usd_per_mt_fuel", source: "t", sigma: 5 },
    { id: "b", label: "b", delta: 20, unit: "usd_per_mt_fuel", source: "t", sigma: 6 },
  ];
  const d = decomposeImpact(voyage, richEstimate, deltas);
  const sa = (5 * 800) / 50000;
  const sb = (6 * 800) / 50000;
  assert.ok(Math.abs(d.net_sigma_usd_mt! - Math.sqrt(sa * sa + sb * sb)) < 1e-9, `${d.net_sigma_usd_mt}`);
});
