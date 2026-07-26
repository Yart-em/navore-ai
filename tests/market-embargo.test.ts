/**
 * The embargo ladder (Market-Execution-SOW X1) — the two load-bearing rules:
 * the clock runs from EVENT time, and release stamps are bucketed so "who
 * heard it first" is not recoverable from the clock.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EMBARGO_HOURS,
  releaseAt,
  isReleaseDue,
  releaseBucket,
  endOfDayUtc,
  RELEASE_BUCKET_MINUTES,
} from "../lib/market/embargo";

test("the ladder itself: immediate / 3h / 12h, in that order", () => {
  assert.equal(EMBARGO_HOURS.tonnage, 0);
  assert.equal(EMBARGO_HOURS.cargo, 0);
  assert.equal(EMBARGO_HOURS.quote, 0);
  assert.equal(EMBARGO_HOURS.nego, 3);
  assert.equal(EMBARGO_HOURS.fixture, 12);
});

test("release_at is event time + embargo, never ingestion time", () => {
  const concluded = new Date("2026-07-26T08:00:00Z");
  assert.equal(releaseAt("fixture", concluded).toISOString(), "2026-07-26T20:00:00.000Z");
  assert.equal(releaseAt("nego", concluded).toISOString(), "2026-07-26T11:00:00.000Z");
  assert.equal(releaseAt("tonnage", concluded).toISOString(), concluded.toISOString());
});

test("a fixture heard 20h late is due immediately (X1.1)", () => {
  const concluded = new Date("2026-07-25T08:00:00Z"); // 26h ago
  const heardNow = new Date("2026-07-26T10:00:00Z");
  assert.ok(isReleaseDue("fixture", concluded, heardNow), "release_at is 12h in the past");

  const fresh = new Date("2026-07-26T09:30:00Z"); // 30 min ago
  assert.ok(!isReleaseDue("fixture", fresh, heardNow), "12h embargo still running");
  assert.ok(!isReleaseDue("nego", fresh, heardNow), "3h embargo still running");
  assert.ok(isReleaseDue("tonnage", fresh, heardNow), "tonnage has no embargo");
});

test("release stamps floor to 15-minute buckets (timing side-channel)", () => {
  assert.equal(releaseBucket(new Date("2026-07-26T10:07:31Z")).toISOString(), "2026-07-26T10:00:00.000Z");
  assert.equal(releaseBucket(new Date("2026-07-26T10:14:59Z")).toISOString(), "2026-07-26T10:00:00.000Z");
  assert.equal(releaseBucket(new Date("2026-07-26T10:15:00Z")).toISOString(), "2026-07-26T10:15:00.000Z");
  // two contributors minutes apart are indistinguishable
  const a = releaseBucket(new Date("2026-07-26T10:02:00Z"));
  const b = releaseBucket(new Date("2026-07-26T10:11:00Z"));
  assert.equal(a.getTime(), b.getTime());
  assert.equal(RELEASE_BUCKET_MINUTES, 15);
});

test("day-precision fixed_on is END-OF-DAY UTC — the embargo is never under-delivered", () => {
  assert.equal(endOfDayUtc("2026-07-26").toISOString(), "2026-07-27T00:00:00.000Z");
  // a fixture fixed at 14:00 and heard at 15:26 must NOT release immediately:
  // its embargo runs to tomorrow noon, not "12h before it was heard"
  const eventTime = endOfDayUtc("2026-07-26");
  assert.ok(!isReleaseDue("fixture", eventTime, new Date("2026-07-26T15:26:00Z")));
  assert.ok(isReleaseDue("fixture", eventTime, new Date("2026-07-27T12:00:00Z")));
  assert.throws(() => endOfDayUtc("garbage"), /unparseable/);
});
