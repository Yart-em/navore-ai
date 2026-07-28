import { test } from "node:test";
import assert from "node:assert/strict";
import { assessBallast, BALLAST_RATIO_MAX, STICKY_DRAUGHT_DAYS } from "../lib/ais/ballast";
import {
  inferOpeningStates, inferOpeningsFromPortCalls, dischargePaceH,
  AIS_INFERENCE_MIN_DWELL_H, AIS_INFERENCE_MIN_DWELL_SMALL_H, MIN_OPENS_IN_H,
  type PortCallLike,
} from "../lib/engine/matching/ais-openings";

/**
 * X14.2 ballast inference + X14.3 three-state openings ladder.
 * The rules the SOW names: no-reference is never guessed, sticky draught is
 * flagged with its age, each state carries its basis.
 */

const NOW = new Date("2026-07-27T12:00:00Z");

// ---------- X14.2 assessBallast ----------

test("ballast ratio: below the threshold is ballast, at/above is not — the boundary is strict", () => {
  const at = assessBallast({ draughtM: BALLAST_RATIO_MAX * 10, summerDraftM: 10, draughtObservedAt: null, lastPortCallAt: null, now: NOW });
  assert.equal(at.state, "not_ballast");
  assert.equal(at.ratio, BALLAST_RATIO_MAX);
  const below = assessBallast({ draughtM: 6.4, summerDraftM: 10, draughtObservedAt: null, lastPortCallAt: null, now: NOW });
  assert.equal(below.state, "ballast");
  assert.equal(below.ratio, 0.64);
});

test("no summer draft → ratio withheld, NEVER guessed", () => {
  const r = assessBallast({ draughtM: 5, summerDraftM: null, draughtObservedAt: null, lastPortCallAt: null, now: NOW });
  assert.equal(r.state, "no_reference");
  assert.equal(r.ratio, null);
  assert.match(r.note, /never guessed/);
});

test("no draught on the fix → unknown, not ballast", () => {
  const r = assessBallast({ draughtM: null, summerDraftM: 10, draughtObservedAt: null, lastPortCallAt: null, now: NOW });
  assert.equal(r.state, "no_reference");
  assert.equal(r.ratio, null);
});

test("sticky draught: a value predating the last port call is flagged with its age", () => {
  const r = assessBallast({
    draughtM: 5, summerDraftM: 10,
    draughtObservedAt: "2026-07-01T00:00:00Z",
    lastPortCallAt: "2026-07-20T00:00:00Z",
    now: NOW,
  });
  assert.equal(r.state, "ballast");
  assert.ok(r.draughtAgeDays != null && r.draughtAgeDays > STICKY_DRAUGHT_DAYS);
  assert.match(r.note, /crew-set/);
  // a draught NEWER than the call is fresh — no flag
  const fresh = assessBallast({
    draughtM: 5, summerDraftM: 10,
    draughtObservedAt: "2026-07-26T00:00:00Z",
    lastPortCallAt: "2026-07-20T00:00:00Z",
    now: NOW,
  });
  assert.equal(fresh.draughtAgeDays, null);
});

// ---------- X14.3 the ladder ----------

const call = (imo: number, port: string, first: string, last: string, departed: string | null): PortCallLike =>
  ({ imo, port, first_seen_at: first, last_seen_at: last, departed_at: departed });

test("the three states each fire with their basis — a seeded discharging → open → departed_ballast track", () => {
  const paceCalls = [
    // port history for the median (BRSSZ: 40h pace)
    call(1, "BRSSZ", "2026-07-01T00:00:00Z", "2026-07-01T10:00:00Z", "2026-07-02T16:00:00Z"),
    call(2, "BRSSZ", "2026-07-05T00:00:00Z", "2026-07-05T10:00:00Z", "2026-07-06T16:00:00Z"),
    call(3, "BRSSZ", "2026-07-08T00:00:00Z", "2026-07-08T10:00:00Z", "2026-07-09T16:00:00Z"),
    // the track: discharging (10h in, pace 40h) → open (30h) → departed ballast
    call(10, "BRSSZ", "2026-07-26T00:00:00Z", "2026-07-26T10:00:00Z", null),
    call(11, "CNSHA", "2026-07-24T00:00:00Z", "2026-07-26T06:00:00Z", null),
    call(12, "EGALY", "2026-07-20T00:00:00Z", "2026-07-21T00:00:00Z", "2026-07-22T00:00:00Z"),
  ];
  const ballast = new Map([[12, { state: "ballast" as const }]]);
  const dest = new Map([[12, "SGSIN"]]);
  const out = inferOpeningStates(paceCalls, { ballastByImo: (i) => ballast.get(i) ?? null, destinationByImo: (i) => dest.get(i) ?? null });
  const byImo = new Map(out.map((o) => [o.imo, o]));

  const disch = byImo.get(10)!;
  assert.equal(disch.state, "discharging");
  assert.ok(disch.opens_in_hours != null && disch.opens_in_hours >= MIN_OPENS_IN_H);
  assert.match(disch.basis, /prospective open/);
  assert.match(disch.basis, /assumed/);

  const open = byImo.get(11)!;
  assert.equal(open.state, "open");
  assert.match(open.basis, /ais_inferred/);

  const dep = byImo.get(12)!;
  assert.equal(dep.state, "departed_ballast");
  assert.equal(dep.open_port, "SGSIN");
  assert.match(dep.basis, /open-on-arrival/);

  // back-compat: the legacy fn returns only the open state
  const legacy = inferOpeningsFromPortCalls(paceCalls);
  assert.deepEqual(legacy.map((o) => o.imo), [11]);
});

test("no pace history → discharging is never guessed", () => {
  const out = inferOpeningStates([call(10, "BRSSZ", "2026-07-26T00:00:00Z", "2026-07-26T10:00:00Z", null)]);
  assert.equal(out.length, 0); // below dwell threshold AND no pace → nothing
});

test("departed in ballast WITHOUT a readable destination is not a candidate", () => {
  const out = inferOpeningStates(
    [call(12, "EGALY", "2026-07-20T00:00:00Z", "2026-07-21T00:00:00Z", "2026-07-22T00:00:00Z")],
    { ballastByImo: () => ({ state: "ballast" }), destinationByImo: () => null },
  );
  assert.equal(out.length, 0);
});

test("departed NOT in ballast is not a ballast candidate, whatever the destination", () => {
  const out = inferOpeningStates(
    [call(12, "EGALY", "2026-07-20T00:00:00Z", "2026-07-21T00:00:00Z", "2026-07-22T00:00:00Z")],
    { ballastByImo: () => ({ state: "not_ballast" }), destinationByImo: () => "SGSIN" },
  );
  assert.equal(out.length, 0);
});

test("dischargePaceH: median of completed dwells, small-sample ports excluded", () => {
  const calls = [
    call(1, "BRSSZ", "2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z", "2026-07-01T10:00:00Z"), // 10h
    call(2, "BRSSZ", "2026-07-02T00:00:00Z", "2026-07-02T01:00:00Z", "2026-07-02T20:00:00Z"), // 20h
    call(3, "BRSSZ", "2026-07-03T00:00:00Z", "2026-07-03T01:00:00Z", "2026-07-04T06:00:00Z"), // 30h
    call(4, "EGALY", "2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z", "2026-07-01T05:00:00Z"), // only 1 completed
  ];
  const pace = dischargePaceH(calls);
  assert.equal(pace.get("BRSSZ"), 20);
  assert.equal(pace.get("EGALY"), undefined);
});

test("X13.3: the small-tonnage threshold is its own constant, and it is shorter", () => {
  assert.ok(AIS_INFERENCE_MIN_DWELL_SMALL_H < AIS_INFERENCE_MIN_DWELL_H);
});

test("X13.3: small tonnage infers open at 12h, big tonnage still needs 24h — per-imo threshold", () => {
  const calls = [call(10, "BRSSZ", "2026-07-26T00:00:00Z", "2026-07-26T18:00:00Z", null)]; // 18h dwell
  const big = inferOpeningStates(calls, { smallTonnageByImo: () => false });
  assert.equal(big.length, 0, "18h < 24h for a big vessel");
  const small = inferOpeningStates(calls, { smallTonnageByImo: () => true });
  assert.equal(small.length, 1);
  assert.equal(small[0].state, "open", "18h ≥ 12h for a small vessel");
});
