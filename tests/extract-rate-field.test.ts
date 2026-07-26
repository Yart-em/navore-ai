/**
 * extract-v0.4: the indicated_rate field — additive to the contract. New
 * payloads carry it; pre-v0.4 payloads still parse (defaults fill), because
 * a breaking change to stored evidence or recorded eval outputs is the one
 * thing an additive field must never become.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { FactSchema } from "../lib/pipeline/extract";

test("a cargo fact with an indicated rate parses with both signals intact", () => {
  const f = FactSchema.parse({
    subject: "grain",
    value: 45000,
    unit: "mt",
    currency: "USD",
    dwt: null,
    laycan_from: "2026-08-01",
    laycan_to: "2026-08-10",
    load_port: "BRSSZ",
    disch_port: "CNSHA",
    indicated_rate: 32.5,
    indicated_rate_unit: "usd_per_mt",
    confidence: 0.7,
    null_reason: null,
  });
  assert.equal(f.value, 45000, "value stays the stem quantity");
  assert.equal(f.indicated_rate, 32.5, "the price signal rides its own field");
  assert.equal(f.indicated_rate_unit, "usd_per_mt");
});

test("a pre-v0.4 payload (no indicated_rate keys) still parses — additive, never breaking", () => {
  const f = FactSchema.parse({
    subject: "MV ALPHA",
    value: 33.0,
    unit: "usd_per_mt",
    currency: "USD",
    dwt: 56732,
    laycan_from: null,
    laycan_to: null,
    load_port: "BRSSZ",
    disch_port: "NLRTM",
    confidence: 0.9,
    null_reason: null,
  });
  assert.equal(f.indicated_rate, null);
  assert.equal(f.indicated_rate_unit, null);
});

test("a bogus unit is rejected at the boundary, not carried downstream", () => {
  assert.throws(() =>
    FactSchema.parse({
      subject: "grain", value: 45000, unit: "mt", currency: "USD", dwt: null,
      laycan_from: null, laycan_to: null, load_port: null, disch_port: null,
      indicated_rate: 32.5, indicated_rate_unit: "dollars per ton",
      confidence: 0.7, null_reason: null,
    }),
  );
});
