import { test } from "node:test";
import assert from "node:assert/strict";
import { noisyOr } from "../lib/pipeline/resolve";
import { dwtBucket, contributorHashHex } from "../lib/pipeline/anonymize";
import { normalizeUnipileEvent } from "../lib/unipile";

// The v0 waypoint-graph engine was deleted after the A/B (it crossed land:
// Rotterdam→Alexandria 1,684 nm vs Pub 151 3,164). Its four golden assertions
// live on, regression-locked against navore-routing/v1, in tests/sea-routing.test.ts.

// ---- Corroboration math ----

test("noisy-OR: single source returns its weighted confidence", () => {
  assert.equal(noisyOr([{ confidence: 0.8, weight: 1 }]), 0.8);
});

test("noisy-OR: two independent sources beat one", () => {
  const one = noisyOr([{ confidence: 0.7, weight: 0.7 }]);
  const two = noisyOr([{ confidence: 0.7, weight: 0.7 }, { confidence: 0.7, weight: 0.7 }]);
  assert.ok(two > one);
  assert.ok(two < 1);
});

test("noisy-OR: zero-weight (telemetry) sources cannot dominate", () => {
  const direct = noisyOr([{ confidence: 0.6, weight: 1 }]);
  const telemetry = noisyOr([{ confidence: 0.6, weight: 0.4 }]);
  assert.ok(direct > telemetry);
});

// ---- Anonymizer wall helpers ----

test("dwt buckets map to the SOW bands", () => {
  assert.equal(dwtBucket(57000), "55-67k");
  assert.equal(dwtBucket(66999), "55-67k");
  assert.equal(dwtBucket(67000), "67-85k");
  assert.equal(dwtBucket(82000), "67-85k");
  assert.equal(dwtBucket(null), null);
});

test("contributor hash is PostgREST bytea format and salted", () => {
  process.env.ANON_SALT = "test-salt";
  const h = contributorHashHex("tenant-1");
  assert.ok(h.startsWith("\\x"));
  assert.equal(h.length, 2 + 64);
  assert.notEqual(contributorHashHex("tenant-1"), contributorHashHex("tenant-2"));
});

// ---- Idempotency fallback (review fix #12) ----

test("unipile fallback ID is stable across retries of the same payload", () => {
  const event = { type: "message_new", account_id: "acc1", message: { text: "mv VESSEL open ppt", timestamp: 1784900000 } };
  const a = normalizeUnipileEvent(event);
  const b = normalizeUnipileEvent({ ...event });
  assert.equal(a.providerEventId, b.providerEventId);
  assert.ok(a.providerEventId.startsWith("sha256:"));
});
