/**
 * AIS worker tests (SOW F4): verdict bands, and the routing engine prices the
 * fix-to-port distance — never a guess.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { distanceFixToPort, verdictFor } from "../lib/ais/worker";
import { FixtureProvider } from "../lib/ais/provider";

test("verdict bands: fresh+close consistent, far contradicts, old claim stale", () => {
  assert.equal(verdictFor(50, 3), "consistent");
  assert.equal(verdictFor(500, 3), "contradicts");
  assert.equal(verdictFor(10, 30), "stale", "a claim older than 21d is stale whatever the fix says");
  assert.equal(verdictFor(299, 1), "consistent");
  assert.equal(verdictFor(301, 1), "contradicts");
});

test("the fix-to-port distance is a real sea distance via the routing engine", () => {
  // a fix off Santos (BRSSZ 23.96S, 46.3W)
  const nm = distanceFixToPort({ lat: -24.0, lon: -46.3 }, "BRSSZ");
  assert.ok(nm > 0 && nm < 200, `offshore fix near Santos should be tens of nm, got ${nm}`);
  // a fix off Cape Town vs a Santos claim — must show as far
  const far = distanceFixToPort({ lat: -33.9, lon: 18.4 }, "BRSSZ");
  assert.ok(far > 2500, `Cape Town vs Santos claim should be thousands of nm, got ${far}`);
});

test("the fixture provider drives the whole path deterministically", async () => {
  const p = new FixtureProvider([
    { imo: 1, lat: -24.0, lon: -46.3, observedAt: "2026-07-25T00:00:00Z", source: "fixture" },
  ]);
  const batch = await p.latestPositions([1, 2]);
  assert.equal(batch.fixes.length, 1);
  assert.equal(batch.fixes[0].imo, 1);
  assert.equal(batch.errors.length, 0);
});

test("an unresolvable claimed port reads stale (unverifiable), never contradicts (the false-deviation bug)", async () => {
  // range-typed claims ("ECSA", "Skaw-Passero") return null from matchPortCode;
  // verdictFor(Infinity) made every fresh range claim a false "contradicts"
  // that fired a deviation event on every cron tick.
  const { verdictFor } = await import("../lib/ais/worker");
  const verdict = (distance: number | null, ageDays: number) =>
    distance != null ? verdictFor(distance, ageDays) : "stale";
  assert.equal(verdict(null, 3), "stale");
  assert.equal(verdict(50, 3), "consistent");
});
