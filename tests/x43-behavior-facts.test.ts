/**
 * X43.4 — the deterministic rungs behind the behavioural verdicts.
 * Projection is arithmetic, not judgment; every reading names its own doubt.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  projectPosition, normalizeLon, threeWayTrim, draughtTrend, riverLegDirection, openness,
} from "../lib/engine/matching/behavior-facts";

test("X43.4: dead reckoning projects along a great circle, and refuses when it cannot", () => {
  // due north at 12 kn for 10 h = 120 nm = 2° of latitude
  const north = projectPosition({ lat: 0, lon: 0, course_deg: 0, speed_kn: 12, hours: 10 })!;
  assert.ok(north, "a making-way hull projects");
  assert.ok(Math.abs(north.lat - 2) < 0.01, `120 nm north of the equator is ~2°N (got ${north.lat})`);
  assert.ok(Math.abs(north.lon) < 0.01, "due north does not change longitude");
  assert.equal(north.distance_nm, 120);
  assert.match(north.basis, /not a declared destination/, "the projection names what it is");

  // due east at the equator: 120 nm ≈ 2° of longitude
  const east = projectPosition({ lat: 0, lon: 0, course_deg: 90, speed_kn: 12, hours: 10 })!;
  assert.ok(Math.abs(east.lon - 2) < 0.02, `120 nm east at the equator is ~2°E (got ${east.lon})`);

  // refusals — never a projection from a zero
  assert.equal(projectPosition({ lat: 10, lon: 10, course_deg: 90, speed_kn: 0.3, hours: 5 }), null, "a ship at anchor has no voyage to extrapolate");
  assert.equal(projectPosition({ lat: 10, lon: 10, course_deg: null, speed_kn: 12, hours: 5 }), null, "no course, no projection");
  assert.equal(projectPosition({ lat: 10, lon: 10, course_deg: 90, speed_kn: 12, hours: 0 }), null);
});

test("X43.4: a projection across the antimeridian stays in the right ocean", () => {
  const p = projectPosition({ lat: 0, lon: 179.5, course_deg: 90, speed_kn: 12, hours: 10 })!;
  assert.ok(p.lon < 0 && p.lon > -180, `crossing 180°E must wrap to negative longitude, got ${p.lon}`);
  assert.ok(Math.abs(p.lon - (-178.5)) < 0.05, `179.5°E + 2° = ~178.5°W (got ${p.lon})`);
  assert.equal(normalizeLon(190), -170);
  assert.equal(normalizeLon(-190), 170);
  assert.equal(normalizeLon(180), 180, "180 stays 180, never flips to -180");
});

test("X43.4: the trim split is THREE-way — indeterminate is not unknown", () => {
  const ballast = threeWayTrim({ draught_m: 5.5, summer_draft_m: 12.5 });
  assert.equal(ballast.trim, "ballast");
  const laden = threeWayTrim({ draught_m: 11.5, summer_draft_m: 12.5 });
  assert.equal(laden.trim, "laden");

  // the dead zone: a reading that exists and supports more than one story
  const mid = threeWayTrim({ draught_m: 9.0, summer_draft_m: 12.5 }); // 72%
  assert.equal(mid.trim, "indeterminate", "the dead zone is not forced either way");
  assert.ok(mid.alternatives.length >= 3, "the alternatives are NAMED, not implied");
  assert.ok(mid.alternatives.some((a) => /part cargo/i.test(a)));
  assert.ok(mid.alternatives.some((a) => /high-density/i.test(a)));
  assert.match(mid.basis, /INDETERMINATE, not a guess/);

  // no reading at all is a DIFFERENT verdict
  const none = threeWayTrim({ draught_m: null, summer_draft_m: 12.5 });
  assert.equal(none.trim, "unknown");
  assert.equal(none.alternatives.length, 0);
  assert.match(none.basis, /absence of a reading is not evidence of ballast/);
  assert.equal(threeWayTrim({ draught_m: 9, summer_draft_m: null }).trim, "unknown", "no marks to read against");
});

test("X43.4: a falling draught is a discharging signal; two readings are the minimum", () => {
  const falling = draughtTrend([
    { draught_m: 11.4, at: "2026-08-01T00:00:00Z" },
    { draught_m: 7.1, at: "2026-08-03T00:00:00Z" },
  ]);
  assert.equal(falling.direction, "falling");
  assert.match(falling.basis, /DISCHARGING/);
  assert.equal(draughtTrend([{ draught_m: 7.0, at: "a" }, { draught_m: 11.2, at: "b" }]).direction, "rising");
  assert.equal(draughtTrend([{ draught_m: 9.0, at: "2026-08-01T00:00:00Z" }, { draught_m: 9.1, at: "2026-08-02T00:00:00Z" }]).direction, "flat");
  const thin = draughtTrend([{ draught_m: 9.0, at: "2026-08-01T00:00:00Z" }]);
  assert.equal(thin.direction, "unreadable");
  assert.match(thin.basis, /never assumed flat/, "one reading is not a trend");
});

test("X43.4: river-leg direction resolves by distance from the mouth", () => {
  const mouth = { lat: 45.0, lon: 29.7 };                 // seaward reference
  const up = { lat: 45.4, lon: 28.05 }, down = { lat: 45.15, lon: 29.4 };
  const seaward = riverLegDirection({ from: up, to: down, mouth });
  assert.equal(seaward.direction, "downriver");
  assert.match(seaward.basis, /CLOSER to the mouth/);
  const inland = riverLegDirection({ from: down, to: up, mouth });
  assert.equal(inland.direction, "upriver");
  // two fixes at the same distance say nothing
  const flat = riverLegDirection({ from: { lat: 45.2, lon: 29.0 }, to: { lat: 45.2, lon: 29.0 }, mouth });
  assert.equal(flat.direction, "indeterminate");
});

test("X43.4: discharged-here is PRIME; ballasted-in carries the may-already-be-fixed caveat", () => {
  const discharged = openness({ trim: "ballast", discharged_here: true, ballasted_in: false });
  assert.equal(discharged.tier, "prime");
  assert.equal(discharged.caveat, null, "a discharge call needs no hedge");

  const ballastedIn = openness({ trim: "ballast", discharged_here: false, ballasted_in: true });
  assert.equal(ballastedIn.tier, "possible");
  assert.match(ballastedIn.caveat!, /may already be fixed/, "X14.2a: AIS cannot see fixtures");
  assert.match(ballastedIn.caveat!, /only the mailbox or a reply confirms open/);

  const neither = openness({ trim: "indeterminate", discharged_here: false, ballasted_in: false });
  assert.equal(neither.tier, "unknown");
  assert.match(neither.basis, /not established by position alone/);
});
