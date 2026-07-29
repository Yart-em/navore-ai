import { test } from "node:test";
import assert from "node:assert/strict";
import { CAPABILITY_REGISTRY, shadowScore, getCapability } from "../lib/copilot/registry";
import { detectLinkedRefs } from "../lib/chat/turn";

/**
 * X21.2 Phase 1 + X21.3: metadata completeness, the shadow score, and the
 * auto-linking detector's payload reads.
 */

test("every registry capability carries VOI metadata (cost, produces, impact) — Phase 1's contract", () => {
  for (const c of CAPABILITY_REGISTRY) {
    assert.ok(c.voi, `${c.name} has no VOI entry`);
    assert.ok(["free", "cheap", "priced"].includes(c.voi!.cost), `${c.name} cost class`);
    assert.ok(["high", "medium", "low"].includes(c.voi!.impact), `${c.name} impact class`);
    assert.ok(Array.isArray(c.voi!.produces) && c.voi!.produces.length > 0, `${c.name} produces nothing?`);
  }
  // the TTL side of the metadata: ≥ 0 everywhere (0 = "never reused", an
  // explicit posture, not a missing one — run_laytime, propose_outreach)
  for (const c of CAPABILITY_REGISTRY) assert.ok(c.freshnessHours >= 0, `${c.name} freshness_ttl`);
});

test("the shadow score is impact-per-cost as a number; metadata-less capabilities score null, not 1.0", () => {
  assert.deepEqual(shadowScore({ cost: "free", produces: ["x"], impact: "high" }), { cost: "free", impact: "high", score: 3 });
  assert.equal(shadowScore({ cost: "priced", produces: ["x"], impact: "low" })!.score, 0.33);
  assert.equal(shadowScore(undefined), null, "no metadata = no score — a fabricated 1.0 would poison the calibration set");
  // the engine-class capabilities price out free-high (deterministic, decision-critical)
  assert.equal(getCapability("run_matching")!.voi!.cost, "free");
  assert.equal(getCapability("run_matching")!.voi!.impact, "high");
});

test("detectLinkedRefs: first entity per slot wins; real payload shapes read; ids never fabricated", () => {
  const refs = detectLinkedRefs([
    { capability: "tonnage_search", result: { summary: "", payload: { vessels: [{ imo: 9633447, name: "PHRYGIA" }, { imo: 7740491 }] }, evidence_refs: [], gaps: [] } },
    { capability: "fixture_search", result: { summary: "", payload: { fixtures: [{ id: "fix-12345678", heard_at: "2026-07-01", rate_value: 22 }] }, evidence_refs: [], gaps: [] } },
    { capability: "nego_reads", result: { summary: "", payload: { negotiation_id: "neg-87654321", levels: [] }, evidence_refs: [], gaps: [] } },
  ]);
  assert.equal(refs.vessel_imo, 9633447, "first vessel, never a merged one");
  assert.equal(refs.fixture_id, "fix-12345678");
  assert.equal(refs.negotiation_id, "neg-87654321");
  assert.equal(refs.estimate_id, null, "no estimate id anywhere — the slot stays empty, never fabricated");
  const empty = detectLinkedRefs([{ capability: "updates_read", result: { summary: "", payload: { updates: [] }, evidence_refs: [], gaps: [] } }]);
  assert.deepEqual(Object.values(empty).filter(Boolean), []);
});
