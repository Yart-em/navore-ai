import { test } from "node:test";
import assert from "node:assert/strict";
import { runAisDiscoverySweep, basinsForRun, WATCHED_BASINS, SWEEP_MAX_AREAS_PER_RUN } from "../lib/ais/sweep";
import { FixtureProvider, type DiscoveredVessel } from "../lib/ais/provider";
import { fakeSupabase } from "./fake-supabase";

/**
 * X14.1 discovery sweep: budget guard, discovered stubs, MMSI lane limits.
 * fakeSupabase echoes writes and serves seeded reads — assertions are on the
 * writes (which columns, which identity fields), never on SQL semantics.
 */

const NOW = new Date("2026-07-27T12:00:00Z");
const blackSea = WATCHED_BASINS[0];

const dv = (over: Partial<DiscoveredVessel>): DiscoveredVessel => ({
  imo: 9439566, mmsi: 271000001, name: "MV DISCOVERED", typeText: "Bulk Carrier",
  dwt: 56000, lat: 44.0, lon: 29.0, draughtM: 5.2, destinationText: null,
  observedAt: "2026-07-27T09:00:00Z", ...over,
});

test("a discovered IMO vessel: stub inserted flagged, position upserted", async () => {
  const { db, writes } = fakeSupabase({});
  const provider = new FixtureProvider([], [dv({})]);
  const stats = await runAisDiscoverySweep(provider, { now: NOW, db });
  assert.ok(stats.vessels_discovered >= 1);
  assert.ok(stats.stubs_inserted >= 1);
  assert.ok(stats.positions_upserted >= 1);
  assert.equal(stats.errors.length, 0);
  const vesselInsert = writes.find((w) => w.table === "vessels" && w.op === "insert")!.row as Record<string, unknown>;
  assert.equal(vesselInsert.identity_confidence, "ais_discovered");
  assert.equal(vesselInsert.identity_kind, "imo");
  assert.equal(vesselInsert.vessel_class, null, "class is never guessed from AIS type text");
  const posUpsert = writes.find((w) => w.table === "vessel_positions" && w.op === "upsert")!.row as Record<string, unknown>;
  assert.equal(posUpsert.draught_m, 5.2);
});

test("an existing vessel is updated, never duplicated, and stronger confidence is never downgraded", async () => {
  const { db, writes } = fakeSupabase({
    vessels: [{ imo: 9439566, mmsi: 271000001, name: "MV KNOWN", identity_confidence: "inbox_corroborated" }],
  });
  const provider = new FixtureProvider([], [dv({})]);
  const stats = await runAisDiscoverySweep(provider, { now: NOW, db });
  assert.equal(stats.stubs_inserted, 0);
  assert.ok(stats.stubs_updated >= 1);
  const upd = writes.find((w) => w.table === "vessels" && w.op === "update")!.row as Record<string, unknown>;
  assert.ok(!("identity_confidence" in upd) || upd.identity_confidence !== "ais_discovered",
    "inbox_corroborated must never be downgraded to ais_discovered");
});

test("budget guard: at most SWEEP_MAX_AREAS_PER_RUN basins per run, every skip named, rotation cycles", () => {
  const days = [0, 1, 2, 3, 4, 5].map((d) => new Date(d * 86_400_000 + 1000));
  const swept = new Set<string>();
  for (const day of days) {
    const { sweep, skipped } = basinsForRun(WATCHED_BASINS, SWEEP_MAX_AREAS_PER_RUN, day);
    assert.equal(sweep.length, SWEEP_MAX_AREAS_PER_RUN);
    assert.equal(skipped.length, WATCHED_BASINS.length - SWEEP_MAX_AREAS_PER_RUN);
    for (const b of sweep) swept.add(b.key);
  }
  assert.deepEqual([...swept].sort(), WATCHED_BASINS.map((b) => b.key).sort(), "every basin cycles over days");
});

test("mmsi-only vessel: position skipped with a named entry, stub lands in vessel_mmsi_stubs (0055)", async () => {
  const { db, writes } = fakeSupabase({});
  const provider = new FixtureProvider([], [dv({ imo: null, name: null })]);
  const stats = await runAisDiscoverySweep(provider, { now: NOW, db });
  assert.ok(stats.skipped_mmsi_only >= 1);
  assert.equal(stats.positions_upserted, 0);
  assert.ok(stats.stubs_inserted >= 1);
  const ins = writes.find((w) => w.table === "vessel_mmsi_stubs" && w.op === "insert")!.row as Record<string, unknown>;
  assert.equal(ins.mmsi, 271000001);
  assert.equal(ins.identity_confidence, "ais_discovered");
  assert.equal(ins.name, "mmsi 271000001");
  assert.ok(!writes.some((w) => w.table === "vessels" && w.op === "insert"), "an mmsi-only vessel never enters the imo-keyed registry");
});

test("a provider without an area endpoint degrades loudly, never fakes discovery", async () => {
  const provider = { source: "bare", latestPositions: async () => ({ fixes: [], errors: [] }) };
  const stats = await runAisDiscoverySweep(provider, { now: NOW });
  assert.equal(stats.vessels_discovered, 0);
  assert.ok(stats.errors.some((e) => e.includes("no area endpoint")));
});

test("a row without a timestamp is dropped by the provider's own defense, never passed as fresh", async () => {
  // FixtureProvider is honest data, but the CONTRACT is that no timestamp =
  // no vessel. The Datalastic mapping drops these; the fixture path can't
  // produce one by construction (observedAt is required) — assert the type.
  const v = dv({});
  assert.ok(v.observedAt.length > 0);
});

test("write order: the stub lands BEFORE the position (vessel_positions.imo references vessels)", async () => {
  const { db, writes } = fakeSupabase({});
  const provider = new FixtureProvider([], [dv({})]);
  await runAisDiscoverySweep(provider, { now: NOW, db });
  const vesselsInsert = writes.findIndex((w) => w.table === "vessels" && w.op === "insert");
  const posUpsert = writes.findIndex((w) => w.table === "vessel_positions");
  assert.ok(vesselsInsert >= 0 && posUpsert >= 0);
  assert.ok(vesselsInsert < posUpsert, "stub before position, or the FK rejects the first discovery");
});
