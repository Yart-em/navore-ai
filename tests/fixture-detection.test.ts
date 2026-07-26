/**
 * Fixture-detection worker — deterministic seams (HANDOFF §6.4).
 * The LLM boundary stays thin; what we gate on is what we test.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildThreadContext,
  DetectedFixture,
  FixtureDetection,
  gateConfidence,
  normalizeVesselName,
} from "../lib/pipeline/detect-fixtures";
import { normalizeName } from "../lib/pipeline/normalize-name";

test("confidence gate: high lands clean, mid goes to the dispute lane, low writes nothing", () => {
  assert.equal(gateConfidence(0.95), "auto");
  assert.equal(gateConfidence(0.8), "auto");
  assert.equal(gateConfidence(0.79), "review");
  assert.equal(gateConfidence(0.5), "review");
  assert.equal(gateConfidence(0.49), "skip");
  assert.equal(gateConfidence(0), "skip");
});

test("vessel name normalization strips prefixes and punctuation for dedupe", () => {
  assert.equal(normalizeVesselName("MV Ocean Star"), "OCEAN STAR");
  assert.equal(normalizeVesselName("M.V. OCEAN  STAR"), "OCEAN STAR");
  assert.equal(normalizeVesselName("m/v Alicia (2016)"), "ALICIA 2016");
  assert.equal(normalizeVesselName("MV OCEAN-STAR"), "OCEANSTAR");
});

test("the detection contract validates a well-formed pass and rejects drift", () => {
  const good = {
    conclusion: "confirmed",
    fixtures: [
      {
        vessel_name: "OCEAN STAR",
        dwt: 56732,
        rate_value: 33.0,
        rate_unit: "usd_per_mt",
        currency: "USD",
        load_port: "Santos",
        disch_port: "Ravenna",
        laycan_from: "2026-08-01",
        laycan_to: "2026-08-05",
        fixed_on: "2026-07-24",
        subs: "clean",
        terms_text: "subs lifted subject stem",
        confidence: 0.9,
        null_reason: null,
      },
    ],
  };
  const parsed = FixtureDetection.parse(good);
  assert.equal(parsed.fixtures.length, 1);
  assert.equal(parsed.fixtures[0].rate_unit, "usd_per_mt");
  assert.equal(parsed.fixtures[0].subs, "clean");

  // a poisoned/drifting output must fail validation before the ledger
  assert.throws(() =>
    FixtureDetection.parse({ conclusion: "maybe", fixtures: [] }),
  );
});

test("strict schema: every fixture key is required", () => {
  const missingKeys = {
    conclusion: "confirmed",
    fixtures: [{ vessel_name: "X", confidence: 0.9 }], // missing the rest
  };
  assert.throws(() => FixtureDetection.parse(missingKeys));
});

test("thread context bounds itself and marks the focus message", () => {
  const focus = { receivedAt: "2026-07-25T10:00:00Z", text: "FIXED CLEAN mv ALICIA 63k dwt" };
  const siblings = Array.from({ length: 20 }, (_, i) => ({
    receivedAt: `2026-07-2${i % 9}T09:00:00Z`,
    direction: i % 2 ? "inbound" : "outbound",
    text: `counter ${i} `.repeat(400),
  }));
  const ctx = buildThreadContext(focus, siblings);
  assert.ok(ctx.includes("FOCUS MESSAGE"));
  assert.ok(ctx.includes("FIXED CLEAN"));
  assert.ok(ctx.length <= 14000, `context ${ctx.length} chars exceeds budget`);
  // oldest context fits first; the focus is always present in full
  assert.ok(ctx.indexOf("FOCUS MESSAGE") > 0);
});

test("linkImo's normalizer IS the resolver's alias form (the two-normalizer bug is dead)", () => {
  // vessel_aliases rows are written by the resolver as normalizeName(subject):
  // lowercase, punctuation→space, "mv" kept. The detector must query with the
  // SAME function — the uppercase MV-stripped form never matches.
  assert.equal(normalizeName("MV Ocean Star"), "mv ocean star");
  assert.equal(normalizeName("M/V OCEAN-STAR"), "m v ocean star");
  // and the two normalizers are deliberately different contracts:
  assert.notEqual(normalizeName("MV Ocean Star"), normalizeVesselName("MV Ocean Star"));
});
