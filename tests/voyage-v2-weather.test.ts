/**
 * Weather derivation tests (SOW F6 S1): the mapping is v0's, per leg now.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { waveToWf } from "../lib/engine/voyage-v2/weather";

test("worst-wave → wf mapping is v0's ladder", () => {
  assert.equal(waveToWf(1.2), 0);
  assert.equal(waveToWf(1.5), 5);
  assert.equal(waveToWf(2.4), 5);
  assert.equal(waveToWf(2.5), 12);
  assert.equal(waveToWf(3.99), 12);
  assert.equal(waveToWf(4.0), 20);
  assert.equal(waveToWf(9), 20);
});
