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

test("dwt buckets map to the SOW bands, edges exact at every rung", () => {
  assert.equal(dwtBucket(57000), "55-67k");
  assert.equal(dwtBucket(66999), "55-67k");
  assert.equal(dwtBucket(67000), "67-85k");
  assert.equal(dwtBucket(82000), "67-85k");
  assert.equal(dwtBucket(null), null);
  // X13.1: the small-tonnage rungs — labels name their edges, boundaries strict
  assert.equal(dwtBucket(2999), "<3k");
  assert.equal(dwtBucket(3000), "3-7.5k");
  assert.equal(dwtBucket(7499), "3-7.5k");
  assert.equal(dwtBucket(7500), "7.5-10k");
  assert.equal(dwtBucket(9999), "7.5-10k");
  assert.equal(dwtBucket(10000), "10-28k");
  assert.equal(dwtBucket(27999), "10-28k");
  assert.equal(dwtBucket(28000), "28-40k");
  assert.equal(dwtBucket(33400), "28-40k"); // the re-golded golden case (ano-rnd-03)
  assert.equal(dwtBucket(39999), "28-40k");
  assert.equal(dwtBucket(40000), "40-55k");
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

test("X42.28(b): the wrapped live-email shape yields sender + thread — the null cohort's bug class, pinned", () => {
  // the documented flat shape still works
  const flat = normalizeUnipileEvent({
    type: "mail_received", account_id: "acc-1",
    message: { id: "mail-1", from_attendee: { identifier: "broker@grain.co", display_name: "Broker" }, subject: "grain stems", date: "2026-08-06T10:00:00Z", conversation_id: "conv-9" },
  });
  assert.equal(flat.sender, "broker@grain.co");
  assert.equal(flat.threadRef, "conv-9");

  // the production failure class: the mail object one wrapper key down
  const wrapped = normalizeUnipileEvent({
    type: "mail_received", account_id: "acc-1",
    email: { id: "mail-2", from_attendee: { identifier: "broker@grain.co" }, conversation_id: "conv-9", date: "2026-08-06T10:00:00Z" },
  });
  assert.equal(wrapped.sender, "broker@grain.co", "the wrapper descends — sender never null on this shape again");
  assert.equal(wrapped.threadRef, "conv-9", "and the thread — the hot path's trigger lives");
  assert.equal(wrapped.providerEventId, "mail-2", "the wrapped id is the dedup key");

  // a second wrapper spelling (payload.message)
  const wrapped2 = normalizeUnipileEvent({
    type: "mail_received", account_id: "acc-1",
    payload: { message: { id: "mail-3", from_attendee: { identifier: "desk@house.co" }, thread_id: "t-7" } },
  });
  assert.equal(wrapped2.sender, "desk@house.co");
  assert.equal(wrapped2.threadRef, "t-7");
});
