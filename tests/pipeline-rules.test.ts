/**
 * Pure-rule exports (the eval canary's lock): aliasMergeDecision + publicationDecision.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { aliasMergeDecision } from "../lib/pipeline/resolve";
import { publicationDecision } from "../lib/pipeline/anonymize";

test("aliasMergeDecision: DWT within ±10% auto-merges at 0.9", () => {
  const d = aliasMergeDecision({ registry_match: { imo: 9123456, dwt: 56732 }, stated_dwt: 57000 });
  assert.equal(d.decision, "merge");
  assert.equal(d.confidence, 0.9);
  assert.equal(d.source, "registry-name+dwt");
});

test("aliasMergeDecision: the inclusive ±10% edge still merges (res-adv-03 pin)", () => {
  const edge = aliasMergeDecision({ registry_match: { imo: 1, dwt: 50000 }, stated_dwt: 55000 });
  assert.equal(edge.decision, "merge", "|stated−registry|/registry == 0.10 exactly still merges");
  const over = aliasMergeDecision({ registry_match: { imo: 1, dwt: 50000 }, stated_dwt: 55001 });
  assert.equal(over.decision, "queue");
  assert.equal(over.confidence, 0.85);
  assert.equal(over.source, "registry-name-only");
});

test("aliasMergeDecision: no stated or registry dwt → merge queue, never a merge", () => {
  assert.equal(aliasMergeDecision({ registry_match: { imo: 1, dwt: 50000 }, stated_dwt: null }).decision, "queue");
  assert.equal(aliasMergeDecision({ registry_match: { imo: 1, dwt: null }, stated_dwt: 55000 }).decision, "queue");
});

test("publicationDecision: parks only when imo present and class missing", () => {
  assert.deepEqual(publicationDecision({ imo: 9123456, vessel_class: null }), { decision: "park", reason: "no_vessel_class" });
  assert.deepEqual(publicationDecision({ imo: null, vessel_class: null }), { decision: "publish", reason: null }, "no imo publishes with a null class");
  assert.deepEqual(publicationDecision({ imo: 9123456, vessel_class: "supramax" }), { decision: "publish", reason: null });
});
