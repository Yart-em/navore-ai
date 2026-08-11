import { test } from "node:test";
import assert from "node:assert/strict";
import { keepsForDryCargo, judgeProbe, verifiedSweepParams, VERIFIED_VENDOR_PARAMS } from "../lib/ais/vendor-filters";
import { runAisDiscoverySweep, circleTiles, anchorsForRun, SWEEP_MAX_AREAS_PER_RUN } from "../lib/ais/sweep";
import { FixtureProvider, type DiscoveredVessel } from "../lib/ais/provider";
import { fakeSupabase } from "./fake-supabase";

/**
 * X14.1 vendor-filter doctrine: the client-side boundary is the correctness
 * boundary; vendor params are probe-adopted cost optimizations only.
 */

const dv = (over: Partial<DiscoveredVessel>): DiscoveredVessel => ({
  imo: 9439566, mmsi: 271000001, name: "MV X", typeText: "Cargo", typeSpecific: "General Cargo",
  dwt: null, lat: 0, lon: 0, draughtM: null, destinationText: null,
  observedAt: "2026-07-27T09:00:00Z", ...over,
});

test("the boundary: dry-cargo specifics keep, tankers/passenger drop, UNKNOWN IS KEPT (coverage belief)", () => {
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "General Cargo" })), true);
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "bulk carrier" })), true);
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "Aggregates Carrier" })), true, "documented dry-bulk, short-sea routine");
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "Oil or Chemical Tanker" })), false);
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "Passenger Ship" })), false);
  // widened from the live probe (2026-07-29): dry-cargo carriers the first
  // list missed, and the sea-river/coaster population the beachhead trades
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "Self Discharging Bulk Carrier" })), true);
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "Ro-Ro or Container Carrier" })), true);
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "Wood Chips Carrier" })), true);
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "Inland, Unknown" })), true, "SORMOVSKIY-class sea-river coasters are the beachhead's core");
  assert.equal(keepsForDryCargo(dv({ typeSpecific: "Palletized Cargo Ship" })), true, "UNDOCUMENTED type_specific keeps — the vendor emits values outside its own docs; an open vocabulary cannot be whitelisted");
  assert.equal(keepsForDryCargo(dv({ typeText: "Tanker", typeSpecific: null })), false);
  assert.equal(keepsForDryCargo(dv({ typeText: "Cargo", typeSpecific: null })), true);
  assert.equal(keepsForDryCargo(dv({ typeText: null, typeSpecific: null })), true, "null-type vessels are a real population — never invisible");
  assert.equal(keepsForDryCargo(dv({ typeText: "Unspecified Coaster", typeSpecific: null })), true, "an unrecognized type errs toward coverage");
});

test("judgeProbe: identity-less rows can never collide into a false pass", () => {
  const a = dv({ imo: null, mmsi: null, name: "VESSEL A", typeSpecific: "General Cargo" });
  const b = dv({ imo: null, mmsi: null, name: "VESSEL B", typeSpecific: "General Cargo" });
  // vendor kept only one of the two identity-less vessels — that is a FAIL,
  // not a collapsed-set pass
  const r = judgeProbe("k", "type", "Cargo", [a, b], [a]);
  assert.equal(r.verdict, "fail");
  assert.equal(r.false_drops.length, 1);
});

test("judgeProbe: identical sets pass; a count match with different members FAILS both ways named", () => {
  const a = dv({ imo: 1, name: "A", typeSpecific: "General Cargo" });
  const b = dv({ imo: 2, name: "B", typeSpecific: "Oil or Chemical Tanker" });
  const c = dv({ imo: 3, name: "C", typeSpecific: "Bulk Carrier" });
  const pass = judgeProbe("k", "type", "Cargo", [a, b, c], [a, c]);
  assert.equal(pass.verdict, "pass");
  assert.equal(pass.client_side_kept, 2);
  assert.equal(pass.vendor_filtered_total, 2);
  // same count, different members: vendor kept the tanker and dropped the bulker
  const fail = judgeProbe("k", "type", "Cargo", [a, b, c], [b, c]);
  assert.equal(fail.verdict, "fail");
  assert.equal(fail.false_keeps.length, 1);
  assert.equal(fail.false_keeps[0].name, "B");
  assert.equal(fail.false_drops.length, 1);
  assert.equal(fail.false_drops[0].name, "A");
  assert.match(fail.note, /NOT adopted/);
});

test("the verified registry starts EMPTY: no vendor param is sent unproven, and the stats say so", async () => {
  assert.equal(VERIFIED_VENDOR_PARAMS.length, 0);
  assert.deepEqual(verifiedSweepParams(), {});
  const SWEPT = anchorsForRun(circleTiles({ key: "test-constanta", lat: 44.2, lon: 28.7, radius_nm: 80 }), SWEEP_MAX_AREAS_PER_RUN, new Date("2026-07-27T12:00:00Z")).sweep;
  const provider = new FixtureProvider([], [
    dv({ lat: SWEPT[0].lat, lon: SWEPT[0].lon, typeSpecific: "General Cargo" }),
    dv({ imo: 1111111, lat: SWEPT[0].lat, lon: SWEPT[0].lon, typeSpecific: "Oil or Chemical Tanker", name: "TANKER" }),
  ]);
  const { db } = fakeSupabase({ sweep_geometry: [{ kind: "port_circle", key: "test-constanta", label: "t", lat: 44.2, lon: 28.7, radius_nm: 80, priority: 10, last_swept_at: null, enabled: true }] });
  const stats = await runAisDiscoverySweep(provider, { now: new Date("2026-07-27T12:00:00Z"), db, smallTonnageOnly: true });
  assert.equal(stats.vessels_discovered, 1, "the tanker is dropped by the CLIENT-side boundary");
  assert.equal(stats.filtered_out_type, 1);
  assert.match(stats.vendor_filters[0], /^none — client-side boundary only/, "an empty registry must never read as a vendor-filtered pull");
});

test("X46.1(a): the dry-cargo boundary is unconditional — a tanker is filtered even without smallTonnageOnly, named in the counts", async () => {
  const SWEPT = anchorsForRun(circleTiles({ key: "test-constanta", lat: 44.2, lon: 28.7, radius_nm: 80 }), SWEEP_MAX_AREAS_PER_RUN, new Date("2026-07-27T12:00:00Z")).sweep;
  const provider = new FixtureProvider([], [
    dv({ lat: SWEPT[0].lat, lon: SWEPT[0].lon, typeSpecific: "Oil or Chemical Tanker" }),
  ]);
  const { db } = fakeSupabase({ sweep_geometry: [{ kind: "port_circle", key: "test-constanta", label: "t", lat: 44.2, lon: 28.7, radius_nm: 80, priority: 10, last_swept_at: null, enabled: true }] });
  const stats = await runAisDiscoverySweep(provider, { now: new Date("2026-07-27T12:00:00Z"), db });
  // X46.1(a) (Artem directive 2026-08-10): the vendor's type= param is
  // probe-rejected, so the client boundary is the ONLY type filter and it
  // runs on every sweep — the pre-directive "boundary off" pin died here
  assert.equal(stats.vessels_discovered, 0);
  assert.equal(stats.filtered_out_type, 1, "the tanker is filtered client-side, counted");
  assert.deepEqual(stats.vendor_filters, []);
});
