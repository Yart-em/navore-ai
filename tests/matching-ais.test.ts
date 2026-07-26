/**
 * AIS-inferred openings (X2.7): only the LATEST open call per vessel, only
 * past the dwell floor, always labelled inference.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { inferOpeningsFromPortCalls, AIS_INFERENCE_MIN_DWELL_H, type PortCallLike } from "../lib/engine/matching/ais-openings";

const call = (over: Partial<PortCallLike>): PortCallLike => ({
  imo: 9123456,
  port: "BRSSZ",
  first_seen_at: "2026-07-24T00:00:00Z",
  last_seen_at: "2026-07-26T00:00:00Z",
  departed_at: null,
  ...over,
});

test("a long open dwell infers an opening, labelled inference end to end", () => {
  const [o] = inferOpeningsFromPortCalls([call({})]);
  assert.equal(o.open_port, "BRSSZ");
  assert.equal(o.open_date, "2026-07-26");
  assert.ok(o.idle_hours >= 48);
  assert.ok(o.basis.startsWith("ais_inferred:"), "the label travels with the datum");
  assert.ok(o.basis.includes("never a heard position"));
});

test("a departed vessel is NOT an opening — where it opens next is not ours to guess", () => {
  assert.equal(inferOpeningsFromPortCalls([call({ departed_at: "2026-07-25T00:00:00Z" })]).length, 0);
});

test("a short dwell is NOT an opening — working a berth is not being open", () => {
  const short = call({ last_seen_at: "2026-07-24T12:00:00Z" });
  assert.equal(inferOpeningsFromPortCalls([short]).length, 0);
  assert.ok(AIS_INFERENCE_MIN_DWELL_H >= 24);
});

test("only the latest call per vessel counts", () => {
  const old = call({ imo: 1, last_seen_at: "2026-07-20T00:00:00Z", departed_at: "2026-07-20T12:00:00Z" });
  const fresh = call({ imo: 1, port: "NLRTM" });
  const [o] = inferOpeningsFromPortCalls([old, fresh]);
  assert.equal(o.open_port, "NLRTM");
});
