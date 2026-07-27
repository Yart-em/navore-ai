/**
 * SoF pipeline tests: two-family reconciliation, conflict lanes, laytime handoff.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileReads, toLaytimeEvents, type SoFEventWithRegion } from "../lib/pipeline/sof";

const ev = (at: string, type: SoFEventWithRegion["type"], note: string | null = null): SoFEventWithRegion => ({
  at, type, note, region: [0.1, 0.2, 0.5, 0.3], berth_seq: null,
});

test("events both models agree on are confirmed, in order", () => {
  const a = [ev("2026-07-20T08:00:00Z", "nor_tendered"), ev("2026-07-21T10:00:00Z", "commenced"), ev("2026-07-23T08:00:00Z", "completed")];
  const b = [ev("2026-07-20T08:30:00Z", "nor_tendered"), ev("2026-07-21T10:20:00Z", "commenced"), ev("2026-07-23T08:40:00Z", "completed")];
  const { confirmed, conflicts } = reconcileReads(a, b);
  assert.equal(confirmed.length, 3);
  assert.equal(conflicts.length, 0);
  assert.ok(Date.parse(confirmed[0].at) < Date.parse(confirmed[1].at));
});

test("time mismatches beyond tolerance go to the conflict lane with BOTH reads", () => {
  const a = [ev("2026-07-20T08:00:00Z", "nor_tendered")];
  const b = [ev("2026-07-20T14:00:00Z", "nor_tendered")];
  const { confirmed, conflicts } = reconcileReads(a, b);
  assert.equal(confirmed.length, 0);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].kind, "time_mismatch");
  assert.ok(conflicts[0].b != null, "the conflicting read rides along for the tap");
});

test("an event one model missed is a conflict, never silently confirmed", () => {
  const a = [ev("2026-07-20T08:00:00Z", "nor_tendered"), ev("2026-07-21T10:00:00Z", "commenced")];
  const b = [ev("2026-07-20T08:10:00Z", "nor_tendered")];
  const { confirmed, conflicts } = reconcileReads(a, b);
  assert.equal(confirmed.length, 1);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].kind, "missing_in_b");
});

test("regions survive reconciliation into laytime handoff", () => {
  const a = [ev("2026-07-20T08:00:00Z", "nor_tendered", "NOR by VHF")];
  const b = [ev("2026-07-20T08:05:00Z", "nor_tendered")];
  const { confirmed } = reconcileReads(a, b);
  assert.deepEqual(confirmed[0].region, [0.1, 0.2, 0.5, 0.3]);
  const lay = toLaytimeEvents(confirmed);
  assert.equal(lay.events[0].note, "NOR by VHF");
  assert.equal(lay.events[0].type, "nor_tendered");
  assert.equal(lay.dropped.length, 0);
});

// ---------- bounty round-1 regressions (the eval-named weakest surfaces) ----------

test("a zone-less print and its offset-annotated twin CONFIRM on every host (round-1 HIGH)", () => {
  // both models read the SAME printed line; B copied the printed offset, A didn't.
  // The old Date.parse comparison made this server-tz-dependent.
  const a = [ev("2026-07-20T20:00:00", "nor_tendered")];
  const b = [ev("2026-07-20T20:00:00+08:00", "nor_tendered")];
  const { confirmed, conflicts } = reconcileReads(a, b);
  assert.equal(confirmed.length, 1, "the printed line is the common ground");
  assert.equal(conflicts.length, 0);
});

test("two explicit offsets naming the SAME instant confirm (true-instant rule)", () => {
  const a = [ev("2026-07-20T20:00:00+08:00", "berthed")];
  const b = [ev("2026-07-20T12:00:00Z", "berthed")];
  const { confirmed, conflicts } = reconcileReads(a, b);
  assert.equal(confirmed.length, 1);
  assert.equal(conflicts.length, 0);
});

test("berth_seq: stated-vs-null confirms, two stated-and-different clash (adjudicated sr-adv-10)", () => {
  const tagged = { ...ev("2026-07-20T08:00:00Z", "berthed"), berth_seq: 1 };
  const untagged = ev("2026-07-20T08:05:00Z", "berthed"); // berth_seq null
  const c1 = reconcileReads([tagged], [untagged]);
  assert.equal(c1.confirmed.length, 1, "one read tagged, the other didn't — the common OCR asymmetry confirms");
  assert.equal(c1.conflicts.length, 0);
  const two = { ...ev("2026-07-20T08:03:00Z", "berthed"), berth_seq: 2 };
  const c2 = reconcileReads([tagged], [two]);
  assert.equal(c2.confirmed.length, 0);
  assert.equal(c2.conflicts[0].kind, "berth_mismatch");
});

test("conflict.index addresses the STORED array order, on both sides (round-1 MEDIUM)", () => {
  // A is stored UNsorted: commenced (21st) at position 0, nor (20th) at 1
  const a = [ev("2026-07-21T10:00:00Z", "commenced"), ev("2026-07-20T08:00:00Z", "nor_tendered")];
  const b = [ev("2026-07-20T08:05:00Z", "nor_tendered"), ev("2026-07-22T09:00:00Z", "shifting")];
  const { conflicts } = reconcileReads(a, b);
  const commenced = conflicts.find((c) => c.a?.type === "commenced")!;
  assert.equal(commenced.index, 0, "commenced is position 0 in the STORED A array");
  const bOnly = conflicts.find((c) => c.kind === "missing_in_a")!;
  assert.equal(bOnly.index, 1, "the B-only event carries its B-array position");
  assert.equal(bOnly.a, null);
  assert.equal(bOnly.b?.type, "shifting");
});

test("a garbage clock pairs with NOTHING — it is a conflict, not a wildcard match", () => {
  const a = [ev("not a timestamp", "nor_tendered")];
  const b = [ev("2026-07-20T08:00:00Z", "nor_tendered")];
  const { confirmed, conflicts } = reconcileReads(a, b);
  assert.equal(confirmed.length, 0);
  assert.equal(conflicts.length, 2); // missing_in_b + missing_in_a
  assert.ok(conflicts.every((c) => c.kind.startsWith("missing")));
});
