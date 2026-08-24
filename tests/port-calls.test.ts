/**
 * Port-call inference tests (SOW F4): slow+near = calling, otherwise not.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { inferCall, nearestPort, shouldCloseCall, NEAR_NM } from "../lib/ais/port-calls";
import { __primeGazetteerCache } from "../lib/engine/matching/gazetteer";
import type { PositionFix } from "../lib/ais/provider";

// X55.10: the attribution index is the gazetteer's — primed (Santos stands
// in for the ports table)
__primeGazetteerCache([{ code: "BRSSZ", name: "Santos", lat: -23.99, lon: -46.3 }]);

const fix = (lat: number, lon: number, speedKn?: number, status?: PositionFix["status"]): PositionFix => ({
  imo: 9123456, lat, lon, speedKn, status, observedAt: "2026-07-26T10:00:00Z", source: "fixture",
});

test("nearestPort resolves within range, null beyond", () => {
  const near = nearestPort(-23.96, -46.3); // Santos
  assert.equal(near!.code, "BRSSZ");
  assert.ok(near!.nm < NEAR_NM);
  assert.equal(nearestPort(0, 0), null, "mid-Atlantic is no port call");
});

test("a stationary vessel off a port is calling at it", () => {
  const call = inferCall(fix(-23.97, -46.32, 0.2, "anchored"));
  assert.ok(call);
  assert.equal(call!.port, "BRSSZ");
});

test("speed or distance means no call — never a false positive", () => {
  assert.equal(inferCall(fix(-23.97, -46.32, 8, "underway")), null, "moving at 8 kn");
  assert.equal(inferCall(fix(0, 0, 0, "anchored")), null, "stationary mid-ocean");
  // underway status with no speed reading is treated as moving (honest default)
  assert.equal(inferCall(fix(-23.97, -46.32, undefined, "underway")), null);
});

test("an open call closes when the vessel moves on", () => {
  assert.equal(shouldCloseCall(fix(-33.9, 18.4, 12, "underway"), "BRSSZ"), true);
  assert.equal(shouldCloseCall(fix(-23.97, -46.32, 0.2, "anchored"), "BRSSZ"), false, "still at anchor off Santos");
});
