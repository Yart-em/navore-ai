/**
 * Calibration-fit tests (SOW F6): v0/v2 breakeven extraction, realized mapping.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { breakevenOf, realizedOf } from "../lib/pipeline/calibration-fit";

test("v2 estimate shape extracts lane + breakeven", () => {
  const b = breakevenOf({
    engine_version: "voyage-v2.0",
    created_at: "2026-07-25",
    outputs: {
      modes: { F: { beFreight: 24.5 } },
      input: { rows: [{ purpose: "load", unlocode: "BRSSZ" }, { purpose: "disch", unlocode: "NLRTM" }] },
    },
  });
  assert.deepEqual(b, { lane: "ECSA→Continent", breakeven: 24.5 });
});

test("v0 estimate shape extracts lane + breakeven", () => {
  const b = breakevenOf({
    engine_version: "voyage-v0.1",
    created_at: "2026-07-25",
    outputs: {
      result: { breakeven_rate_usd_mt_at_target_tce: { rate: 22.8 } },
      route: { load: "BRSSZ", disch: "NLRTM" },
    },
  });
  assert.deepEqual(b, { lane: "ECSA→Continent", breakeven: 22.8 });
});

test("no breakeven, no extraction — and no invented lane", () => {
  assert.equal(breakevenOf({ engine_version: "x", created_at: "", outputs: {} }), null);
  assert.equal(breakevenOf({
    engine_version: "x", created_at: "",
    outputs: { modes: { F: { beFreight: 24 } }, input: { rows: [{ purpose: "load", unlocode: "ZZZZZ" }, { purpose: "disch", unlocode: "NLRTM" }] } },
  }), null);
});

test("realized fixtures map only usd_per_mt with resolvable ports", () => {
  assert.deepEqual(
    realizedOf({ rate: { value: 23.5, unit: "usd_per_mt" }, terms: { load_port: "Santos", disch_port: "Rotterdam" } }),
    { lane: "ECSA→Continent", realized: 23.5 },
  );
  assert.equal(realizedOf({ rate: { value: 1500000, unit: "lumpsum" }, terms: { load_port: "Santos", disch_port: "Rotterdam" } }), null);
  assert.equal(realizedOf({ rate: { value: 23.5, unit: "usd_per_mt" }, terms: { load_port: "somewhere", disch_port: "Rotterdam" } }), null);
});
