import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHeartbeatRow, withHeartbeat } from "../lib/ops/heartbeat";

/**
 * X11.2 heartbeat contract. The row-builder is pure and carries the logic;
 * the shell is tested through its no-DB behaviour (insert failure must never
 * mask the run's outcome — that is the whole point of the design).
 */

const T0 = new Date("2026-07-27T10:00:00Z");
const T1 = new Date("2026-07-27T10:00:41Z");
const identity = (s: Record<string, unknown>) => ({
  claimed: s.claimed as number, processed: s.processed as number, failed: s.failed as number,
  errors: s.errors as string[], cursorAfter: s.cursor as string,
});

test("clean run: typed columns from the map, ok, stats verbatim", () => {
  const stats = { claimed: 5, processed: 4, failed: 1, errors: ["one bad row"], cursor: "msg_99", extra: "kept" };
  const row = buildHeartbeatRow("extract", T0, T1, stats, null, identity);
  assert.equal(row.worker, "extract");
  assert.equal(row.ok, true);
  assert.equal(row.rows_claimed, 5);
  assert.equal(row.rows_processed, 4);
  assert.equal(row.rows_failed, 1);
  assert.deepEqual(row.errors, ["one bad row"]);
  assert.equal(row.cursor_after, "msg_99");
  assert.equal(row.cursor_before, null);
  assert.deepEqual(row.stats, stats); // full object survives, not just the projection
  assert.equal(row.started_at, T0.toISOString());
  assert.equal(row.finished_at, T1.toISOString());
});

test("thrown run: ok=false, the throw is the first error, stats null", () => {
  const row = buildHeartbeatRow("release", T0, T1, null, new Error("db gone"), identity);
  assert.equal(row.ok, false);
  assert.deepEqual(row.errors, ["run threw: db gone"]);
  assert.equal(row.rows_processed, null);
  assert.equal(row.stats, null);
});

test("non-Error throws stringify instead of crashing the builder", () => {
  const row = buildHeartbeatRow("w", T0, T1, null, "plain string failure", identity);
  assert.equal(row.ok, false);
  assert.deepEqual(row.errors, ["run threw: plain string failure"]);
});

test("null stays null, never 0 — a queue-less worker must not read as dry", () => {
  const row = buildHeartbeatRow("watch", T0, T1, { events_detected: 3, errors: [] }, null,
    (s) => ({ processed: s.events_detected as number, errors: s.errors as string[] }));
  assert.equal(row.rows_claimed, null);
  assert.equal(row.rows_failed, null);
  assert.equal(row.rows_processed, 3);
});

test("non-finite and fractional counts normalise; junk error entries drop", () => {
  const row = buildHeartbeatRow("w", T0, T1, {}, null, () => ({
    claimed: NaN, processed: 4.9, failed: Infinity, errors: ["real", 7 as unknown as string],
  }));
  assert.equal(row.rows_claimed, null);
  assert.equal(row.rows_processed, 4);
  assert.equal(row.rows_failed, null);
  assert.deepEqual(row.errors, ["real"]);
});

test("a throwing map degrades loudly instead of losing the heartbeat", () => {
  const row = buildHeartbeatRow("w", T0, T1, { anything: 1 }, null, () => { throw new Error("bad map"); });
  assert.equal(row.ok, true); // the RUN was fine; only the projection failed
  assert.equal(row.rows_processed, null);
  assert.deepEqual(row.errors, ["heartbeat map threw: bad map"]);
});

test("error tail is bounded: 25 entries → 20 + marker; long strings clipped", () => {
  const many = Array.from({ length: 25 }, (_, i) => `e${i}`);
  const row = buildHeartbeatRow("w", T0, T1, {}, null, () => ({ errors: many }));
  assert.equal(row.errors.length, 21);
  assert.equal(row.errors[19], "e19");
  assert.match(row.errors[20], /5 more/);
  const long = buildHeartbeatRow("w", T0, T1, {}, null, () => ({ errors: ["x".repeat(600)] }));
  assert.equal(long.errors[0].length, 501); // 500 + ellipsis
});

test("withHeartbeat returns the run's stats even when the insert cannot happen (no env)", async () => {
  const stats = await withHeartbeat("watch", async () => ({ events_detected: 2, errors: [] }),
    (s) => ({ processed: s.events_detected, errors: s.errors }));
  assert.equal(stats.events_detected, 2);
});

test("withHeartbeat rethrows the run's error even when the insert cannot happen", async () => {
  await assert.rejects(
    withHeartbeat("release", async () => { throw new Error("boom"); }, () => ({})),
    /boom/,
  );
});
