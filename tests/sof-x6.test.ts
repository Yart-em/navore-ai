/**
 * SoF v2 (Market-Execution-SOW X6): the full event vocabulary with nothing
 * silently dropped, berth_seq multi-berth windows, the X6.3 reconciliation
 * fix (a type disagreement is ONE conflict carrying both reads — the case
 * that was structurally unreachable), and timezone capture.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileReads, toLaytimeEvents, SoFRead, type SoFEventWithRegion } from "../lib/pipeline/sof";
import { computeLaytime } from "../lib/engine/laytime";

const ev = (at: string, type: SoFEventWithRegion["type"], over: Partial<SoFEventWithRegion> = {}): SoFEventWithRegion => ({
  at, type, note: null, region: [0.1, 0.2, 0.5, 0.3], berth_seq: null, ...over,
});

/* ─── X6.1: vocabulary + nothing silently dropped ─── */

test("X6.1: the zod contract requires verbatim text for 'other' (an unrecognized line is data)", () => {
  assert.throws(() =>
    SoFRead.parse({
      events: [{ at: "2026-07-20T08:00:00Z", type: "other", note: null, region: null, berth_seq: null }],
      vessel_name: null, port: null, cargo_qty_mt: null, tz_name: null, notes: null,
    }),
  );
  const ok = SoFRead.parse({
    events: [{ at: "2026-07-20T08:00:00Z", type: "other", note: "C/P ABT 14 HRS?", region: null, berth_seq: null }],
    vessel_name: null, port: null, cargo_qty_mt: null, tz_name: null, notes: null,
  });
  assert.equal(ok.events[0].note, "C/P ABT 14 HRS?");
});

test("X6.1: typed stops pass through with berth_seq; the engine gets only computable types, the rest is LOUDLY listed", () => {
  const confirmed = [
    ev("2026-07-20T08:00:00Z", "nor_tendered"),
    ev("2026-07-20T10:00:00Z", "anchored"),
    ev("2026-07-20T12:00:00Z", "pilot_on"),
    ev("2026-07-20T14:00:00Z", "berthed", { berth_seq: 1 }),
    ev("2026-07-20T15:00:00Z", "hoses_connected", { berth_seq: 1 }),
    ev("2026-07-21T08:00:00Z", "rain_stop", { berth_seq: 1, note: "rain 08:00-10:00" }),
    ev("2026-07-21T10:00:00Z", "commenced", { berth_seq: 1 }),
    ev("2026-07-23T08:00:00Z", "completed", { berth_seq: 1 }),
  ];
  const { events, dropped } = toLaytimeEvents(confirmed);
  assert.equal(events.length, 4, "nor/berthed/commenced/completed only");
  assert.equal(events[1].berth_seq, 1, "berth_seq rides into the engine (X6.2)");
  assert.deepEqual(
    dropped.map((d) => d.type).sort(),
    ["anchored", "hoses_connected", "pilot_on", "rain_stop"],
    "every non-computable type is listed with its note — nothing silently dropped",
  );
  assert.ok(dropped.find((d) => d.type === "rain_stop")!.note!.includes("rain"));
});

/* ─── X6.2: per-berth windows in the engine ─── */

test("X6.2: a two-berth SoF yields two windows; headline math unchanged", () => {
  const result = computeLaytime({
    terms: { form: "gencon", basis: "shinc", rate_mt_day: 10000, turn_time_hours: 12, nor_tendered_at: "2026-07-20T00:00:00Z" },
    cargo_qty_mt: 10000,
    events: [
      { at: "2026-07-20T00:00:00Z", type: "nor_tendered" },
      { at: "2026-07-20T06:00:00Z", type: "berthed", berth_seq: 1 },
      { at: "2026-07-21T06:00:00Z", type: "berthed", berth_seq: 2 },
      { at: "2026-07-23T06:00:00Z", type: "completed", berth_seq: 2 },
    ],
  });
  assert.ok(result.per_berth, "windows split when berth_seq is present");
  assert.equal(result.per_berth!.length, 2);
  assert.equal(result.per_berth![0].window_hours, 24);
  assert.equal(result.per_berth![1].window_hours, 48);
  assert.equal(result.used_hours, 66, "NOR+12h → completed = 2d18h — the headline math is untouched by the split");
  assert.ok(result.audit.some((l) => l.includes("berth 1: window")));
});

test("X6.2: no berth_seq → no per_berth key at all (backwards compatible)", () => {
  const result = computeLaytime({
    terms: { form: "gencon", basis: "shinc", rate_mt_day: 10000, turn_time_hours: 12, nor_tendered_at: "2026-07-20T00:00:00Z" },
    cargo_qty_mt: 10000,
    events: [
      { at: "2026-07-20T00:00:00Z", type: "nor_tendered" },
      { at: "2026-07-20T06:00:00Z", type: "berthed" },
      { at: "2026-07-22T06:00:00Z", type: "completed" },
    ],
  });
  assert.equal(result.per_berth, undefined);
});

/* ─── X6.3: the reconciliation fix ─── */

test("X6.3 pin: a same-time type disagreement is ONE type_mismatch carrying BOTH reads (was: two missing ghosts)", () => {
  const a = [ev("2026-07-20T10:00:00Z", "berthed")];
  const b = [ev("2026-07-20T10:10:00Z", "commenced")];
  const { confirmed, conflicts } = reconcileReads(a, b);
  assert.equal(confirmed.length, 0);
  assert.equal(conflicts.length, 1, "one conflict, not a ghost pair");
  assert.equal(conflicts[0].kind, "type_mismatch");
  assert.equal(conflicts[0].a!.type, "berthed");
  assert.equal(conflicts[0].b!.type, "commenced", "the disagreeing read rides along for the one-tap lane");
});

test("X6.3: same-type beyond tolerance still reads time_mismatch; agreement still confirms", () => {
  const t = reconcileReads([ev("2026-07-20T08:00:00Z", "nor_tendered")], [ev("2026-07-20T14:00:00Z", "nor_tendered")]);
  assert.equal(t.conflicts[0].kind, "time_mismatch");
  const c = reconcileReads([ev("2026-07-20T08:00:00Z", "nor_tendered")], [ev("2026-07-20T08:30:00Z", "nor_tendered")]);
  assert.equal(c.confirmed.length, 1);
});

/* ─── X6.4: timezone capture ─── */

test("X6.4: tz_name parses and rides the read (feeds X7.1's port-local calendars)", () => {
  const r = SoFRead.parse({
    events: [],
    vessel_name: "MV X", port: "Singapore", cargo_qty_mt: null, tz_name: "Asia/Singapore", notes: null,
  });
  assert.equal(r.tz_name, "Asia/Singapore");
  const noTz = SoFRead.parse({ events: [], vessel_name: null, port: null, cargo_qty_mt: null, tz_name: null, notes: null });
  assert.equal(noTz.tz_name, null, "unstated zone stays null — X7.1 rejects guessing");
});

test("X6.3 steal-proof: dense adjacent sequences keep their same-type partners (agreement is not a phantom conflict)", () => {
  // Both models AGREE on the sequence with ±30min jitter crossing adjacent
  // events — greedy any-type-nearest stole partners here; same-type-in-window
  // must always win.
  const a = [
    ev("2026-07-20T10:00:00Z", "berthed"),
    ev("2026-07-20T10:30:00Z", "hoses_connected"),
    ev("2026-07-20T11:00:00Z", "commenced"),
  ];
  const b = [
    ev("2026-07-20T10:05:00Z", "berthed"),
    ev("2026-07-20T10:35:00Z", "hoses_connected"),
    ev("2026-07-20T11:05:00Z", "commenced"),
  ];
  const { confirmed, conflicts } = reconcileReads(a, b);
  assert.equal(confirmed.length, 3, `all three agreed events confirm, got ${conflicts.map((c) => c.kind).join(",")}`);
  assert.equal(conflicts.length, 0);
});

test("X6.3: a B-only event is missing_in_a with the B read in the B slot (provenance is not inverted)", () => {
  const a = [ev("2026-07-20T08:00:00Z", "nor_tendered")];
  const b = [ev("2026-07-20T08:10:00Z", "nor_tendered"), ev("2026-07-20T10:00:00Z", "commenced")];
  const { conflicts } = reconcileReads(a, b);
  const leftover = conflicts.find((c) => c.kind === "missing_in_a")!;
  assert.ok(leftover, "a B-only event reports as missing_in_a");
  assert.equal(leftover.a, null);
  assert.equal(leftover.b!.type, "commenced");
});

test("X6.2: a berth_seq disagreement is a berth_mismatch, never a confirmation (two windows must not merge)", () => {
  const a = [ev("2026-07-20T10:00:00Z", "berthed", { berth_seq: 1 })];
  const b = [ev("2026-07-20T10:05:00Z", "berthed", { berth_seq: 2 })];
  const { confirmed, conflicts } = reconcileReads(a, b);
  assert.equal(confirmed.length, 0);
  assert.equal(conflicts[0].kind, "berth_mismatch");
});

test("X6.4: zone-less printed times localize to offset-bearing instants; explicit offsets pass through", () => {
  const { localizeSofEvents } = require("../lib/pipeline/sof") as typeof import("../lib/pipeline/sof");
  const [zoned, passthrough] = localizeSofEvents(
    [
      ev("2026-07-17T20:00:00", "commenced"),
      ev("2026-07-17T20:00:00Z", "berthed"),
    ],
    "Asia/Singapore",
  );
  assert.equal(zoned.at, "2026-07-17T12:00:00.000Z", "printed 20:00 SGT becomes 12:00Z — never server-local");
  assert.equal(passthrough.at, "2026-07-17T20:00:00Z", "explicit offsets are untouched");
});

// ---------- bounty round-1 regressions ----------

test("localizeSofEvents never throws: a DST-gap wall clock stays as printed + warns (round-1 HIGH)", async () => {
  const { localizeSofEvents } = await import("../lib/pipeline/sof");
  const gap = [{ at: "2026-03-08T02:30:00", type: "commenced" as const, note: null, region: null, berth_seq: null }];
  const warnings: string[] = [];
  const out = localizeSofEvents(gap, "America/New_York", (m) => warnings.push(m));
  assert.equal(out[0].at, "2026-03-08T02:30:00"); // as printed, not a crash
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /not localizable/);
});

test("zoneIsValid rejects the system prompt's own 'GMT+8' example", async () => {
  const { zoneIsValid } = await import("../lib/pipeline/sof");
  assert.equal(zoneIsValid("GMT+8"), false);
  assert.equal(zoneIsValid("Asia/Singapore"), true);
});

test("salvageSoFEvents: one illegal event drops with a reason, the rest survive (round-1 MEDIUM)", async () => {
  const { salvageSoFEvents } = await import("../lib/pipeline/sof");
  const { events, dropped } = salvageSoFEvents([
    { at: "2026-07-20T08:00:00Z", type: "nor_tendered", note: null, region: [0.1, 0.2, 0.5, 0.3], berth_seq: null },
    { at: "2026-07-21T10:00:00Z", type: "commenced", note: null, region: [0.1, 0.2], berth_seq: null }, // 2-element region
    { at: "2026-07-22T09:00:00Z", type: "other", note: null, region: null, berth_seq: null }, // 'other' without note
  ]);
  assert.equal(events.length, 1);
  assert.equal(dropped.length, 2);
  assert.equal(dropped[0].index, 1);
  assert.match(dropped[0].reason + dropped[1].reason, /region|other|note/i);
});

test("documentTzDecision: contested zones localize nothing; invalid zones degrade named (pure, gatable)", async () => {
  const { documentTzDecision } = await import("../lib/pipeline/sof");
  assert.deepEqual(documentTzDecision("Asia/Singapore", "Asia/Singapore"), { tzName: "Asia/Singapore", tzDisagree: false, invalidZone: null });
  assert.deepEqual(documentTzDecision("Asia/Singapore", "UTC"), { tzName: null, tzDisagree: true, invalidZone: null });
  assert.deepEqual(documentTzDecision("GMT+8", null), { tzName: null, tzDisagree: false, invalidZone: "GMT+8" });
  assert.deepEqual(documentTzDecision(null, null), { tzName: null, tzDisagree: false, invalidZone: null });
  assert.deepEqual(documentTzDecision(null, "America/New_York"), { tzName: "America/New_York", tzDisagree: false, invalidZone: null });
});

test("scalarConflictsFromReads: 20% qty error flags, 0.04% passes, name mismatch flags, nulls never flag (pure, gatable)", async () => {
  const { scalarConflictsFromReads } = await import("../lib/pipeline/sof");
  const base = { vessel_name: "MV A", port: "Singapore", cargo_qty_mt: 45000 };
  assert.deepEqual(scalarConflictsFromReads(base, { ...base }), []);
  const qty = scalarConflictsFromReads(base, { ...base, cargo_qty_mt: 54000 });
  assert.deepEqual(qty.map((c) => c.field), ["cargo_qty_mt"]);
  assert.deepEqual(scalarConflictsFromReads(base, { ...base, cargo_qty_mt: 45017 }), []); // 0.04% — inside the band
  assert.deepEqual(scalarConflictsFromReads(base, { ...base, port: "singapore" }).map((c) => c.field), ["port"]);
  assert.deepEqual(scalarConflictsFromReads({ ...base, vessel_name: null }, base), []); // one side unread — never a conflict
});
