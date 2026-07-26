/**
 * Backtest + flip tests (SOW F7): the hit rule is honest, hit rate needs n.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { isHit } from "../lib/signals/backtest";

test("a hit is |realized − predicted| ≤ band — never a shrug", () => {
  assert.equal(isHit(24.0, 0.5, 24.4), true);
  assert.equal(isHit(24.0, 0.5, 24.5), true, "band edge is a hit");
  assert.equal(isHit(24.0, 0.5, 24.51), false);
  assert.equal(isHit(24.0, 0.3, 23.6), false);
  assert.equal(isHit(24.0, 0.3, 23.7), true);
});

test("zero band requires exact agreement", () => {
  assert.equal(isHit(24.0, 0, 24.0), true);
  assert.equal(isHit(24.0, 0, 24.01), false);
});
