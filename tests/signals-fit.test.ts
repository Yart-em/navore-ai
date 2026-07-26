/**
 * Signals fit worker tests (SOW F7): observation building is honest by construction.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { fixtureToObservation, quoteToObservation } from "../lib/pipeline/signals-fit";

const laneMap = (cls: string, load: string, disch: string) =>
  cls === "supramax" && load === "ECSA" && disch === "Continent" ? { cellId: "7", basinId: "ECSA|Continent" } : null;

test("a usd/mt fixture with resolvable lane becomes an observation", () => {
  const o = fixtureToObservation(
    { rate: { value: 24.5, unit: "usd_per_mt", currency: "USD" }, terms: { load_port: "Santos", disch_port: "Rotterdam" }, fixed_on: "2026-07-10" },
    laneMap,
    () => "supramax",
  );
  assert.ok(o);
  assert.equal(o!.rate, 24.5);
  assert.equal(o!.cell_id, "7");
  assert.equal(o!.weight, 1);
});

test("lumpsum or day-rate fixtures never enter a $/mt pool", () => {
  assert.equal(fixtureToObservation({ rate: { value: 1500000, unit: "lumpsum", currency: "USD" }, terms: { load_port: "Santos", disch_port: "Rotterdam" }, fixed_on: "2026-07-10" }, laneMap, () => "supramax"), null);
  assert.equal(fixtureToObservation({ rate: { value: 21500, unit: "usd_per_day", currency: "USD" }, terms: { load_port: "Santos", disch_port: "Rotterdam" }, fixed_on: "2026-07-10" }, laneMap, () => "supramax"), null);
});

test("unresolvable ports or classes drop out — no invented cells", () => {
  assert.equal(fixtureToObservation({ rate: { value: 24, unit: "usd_per_mt" }, terms: { load_port: "somewhere", disch_port: "Rotterdam" }, fixed_on: "2026-07-10" }, laneMap, () => "supramax"), null);
  assert.equal(fixtureToObservation({ rate: { value: 24, unit: "usd_per_mt" }, terms: { load_port: "Santos", disch_port: "Rotterdam" }, fixed_on: "2026-07-10" }, laneMap, () => null), null);
  assert.equal(fixtureToObservation({ rate: { value: 24, unit: "usd_per_mt" }, terms: { load_port: "Santos", disch_port: "Rotterdam" }, fixed_on: null }, laneMap, () => "supramax"), null);
});

test("quotes weigh half of fixtures", () => {
  const o = quoteToObservation(
    { payload: { value: 25, unit: "usd_per_mt", load_port: "Santos", disch_port: "Rotterdam" }, observed_at: "2026-07-12" },
    laneMap,
    () => "supramax",
  );
  assert.equal(o!.weight, 0.5);
});
