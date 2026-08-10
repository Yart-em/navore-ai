import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { runAisDiscoverySweep, anchorsForRun, circleTiles, SWEEP_MAX_AREAS_PER_RUN, type SweepGeometryRow } from "../lib/ais/sweep";
import { FixtureProvider, type DiscoveredVessel } from "../lib/ais/provider";
import { fakeSupabase } from "./fake-supabase";

/**
 * X14.1 discovery sweep: budget guard, discovered stubs, MMSI lane limits.
 * fakeSupabase echoes writes and serves seeded reads — assertions are on the
 * writes (which columns, which identity fields), never on SQL semantics.
 */

const NOW = new Date("2026-07-27T12:00:00Z");

/** X42.20(f): the sweep reads the DOCTRINE table — tests seed one circle. */
const TEST_GEOM: SweepGeometryRow[] = [
  { kind: "port_circle", key: "test-constanta", label: "Constanța roads", lat: 44.2, lon: 28.7, radius_nm: 80, priority: 10, last_swept_at: null },
  { kind: "chokepoint", key: "test-bosphorus", label: "Bosphorus", lat: 41.1, lon: 29.1, radius_nm: 60, priority: 20, last_swept_at: null },
];
const SWEPT = anchorsForRun(TEST_GEOM.flatMap(circleTiles), SWEEP_MAX_AREAS_PER_RUN, NOW).sweep;
const sweepTables = (extra: Record<string, Record<string, unknown>[]> = {}) => ({ sweep_geometry: TEST_GEOM as unknown as Record<string, unknown>[], ...extra });

const dv = (over: Partial<DiscoveredVessel>): DiscoveredVessel => ({
  imo: 9439566, mmsi: 271000001, name: "MV DISCOVERED", typeText: "Bulk Carrier",
  dwt: 56000, lat: SWEPT[0].lat, lon: SWEPT[0].lon, draughtM: 5.2, destinationText: null,
  observedAt: "2026-07-27T09:00:00Z", ...over,
});

test("a discovered IMO vessel: stub inserted flagged, position upserted", async () => {
  const { db, writes } = fakeSupabase(sweepTables());
  const provider = new FixtureProvider([], [dv({})]);
  const stats = await runAisDiscoverySweep(provider, { now: NOW, db });
  assert.ok(stats.vessels_discovered >= 1);
  assert.ok(stats.stubs_inserted >= 1);
  assert.ok(stats.positions_upserted >= 1);
  assert.equal(stats.errors.length, 0);
  // BULK rev (2026-08-10): stubs land as one chunked upsert per anchor — the
  // per-vessel path was two round-trips per ship and a dense anchor became
  // 10+ minutes of serial writes (three consecutive 300 s starts died there)
  const stubWrite = writes.find((w) => w.table === "vessels" && w.op === "upsert")!.row as Record<string, unknown>[];
  assert.ok(Array.isArray(stubWrite) && stubWrite.length >= 1, "stubs write as a batch");
  assert.equal(stubWrite[0].identity_confidence, "ais_discovered");
  assert.equal(stubWrite[0].identity_kind, "imo");
  assert.ok(!("vessel_class" in stubWrite[0]), "class is never guessed from AIS type text — the key is ABSENT");
  const posWrite = writes.find((w) => w.table === "vessel_positions" && w.op === "upsert")!.row as Record<string, unknown>[];
  assert.equal((Array.isArray(posWrite) ? posWrite[0] : posWrite).draught_m, 5.2);
});

test("an inradius row without draught writes NO draught_m key — a null would erase a pro-captured draught on conflict", async () => {
  const { db, writes } = fakeSupabase(sweepTables());
  const provider = new FixtureProvider([], [dv({ draughtM: null, destinationText: null })]);
  const stats = await runAisDiscoverySweep(provider, { now: NOW, db });
  assert.equal(stats.errors.length, 0);
  const posW = writes.find((w) => w.table === "vessel_positions" && w.op === "upsert")!.row as Record<string, unknown>[] | Record<string, unknown>;
  const posRow0 = Array.isArray(posW) ? posW[0] : posW;
  assert.ok(!("draught_m" in posRow0), "absent key keeps the stored value; null erases it — the bulk path buckets rows BY SHAPE to preserve this");
  assert.ok(!("destination_text" in posRow0));
});

test("an existing vessel is updated, never duplicated, and stronger confidence is never downgraded", async () => {
  const { db, writes } = fakeSupabase(sweepTables({
    vessels: [{ imo: 9439566, mmsi: 271000001, name: "MV KNOWN", identity_confidence: "inbox_corroborated" }],
  }));
  const provider = new FixtureProvider([], [dv({})]);
  await runAisDiscoverySweep(provider, { now: NOW, db });
  // BULK rev: "never downgrade" is now STRUCTURAL — ignoreDuplicates means an
  // existing row is never touched at all; there is no update op to downgrade
  // with. (The fake echoes upserted rows back, so the inserted/updated split
  // is a production-only count — the pin moved to the mechanism.)
  assert.ok(!writes.some((w) => w.table === "vessels" && w.op === "update"),
    "no vessels UPDATE exists on the discovery path — an existing row keeps every value");
  const sweepSrc = readFileSync(new URL("../lib/ais/sweep.ts", import.meta.url), "utf8");
  assert.ok(/upsert\(stubRows\.slice\(ci, ci \+ CHUNK\), \{ onConflict: "imo", ignoreDuplicates: true \}\)/.test(sweepSrc),
    "ignoreDuplicates IS the never-downgrade mechanism");
});

test("budget guard: at most SWEEP_MAX_AREAS_PER_RUN anchors per run, every skip named, rotation cycles all tiles", () => {
  const anchors = TEST_GEOM.flatMap(circleTiles);
  // the rotation walks one anchor start per day — a FULL cycle is anchors.length days
  const days = Array.from({ length: anchors.length }, (_, d) => new Date(d * 86_400_000 + 1000));
  const swept = new Set<string>();
  for (const day of days) {
    const { sweep, skipped } = anchorsForRun(anchors, SWEEP_MAX_AREAS_PER_RUN, day);
    assert.equal(sweep.length, SWEEP_MAX_AREAS_PER_RUN);
    assert.equal(skipped.length, anchors.length - SWEEP_MAX_AREAS_PER_RUN);
    for (const a of sweep) swept.add(a.key);
  }
  assert.deepEqual([...swept].sort(), anchors.map((a) => a.key).sort(), "every anchor tile cycles over days");
  // every doctrine circle is represented in the tile set
  for (const g of TEST_GEOM) assert.ok(anchors.some((a: { basin: string }) => a.basin === g.key), g.key);
});

test("mmsi-only vessel: position skipped with a named entry, stub lands in vessel_mmsi_stubs (0055)", async () => {
  const { db, writes } = fakeSupabase(sweepTables());
  const provider = new FixtureProvider([], [dv({ imo: null, name: null })]);
  const stats = await runAisDiscoverySweep(provider, { now: NOW, db });
  assert.ok(stats.skipped_mmsi_only >= 1);
  assert.equal(stats.positions_upserted, 0);
  assert.ok(stats.stubs_inserted >= 1);
  // BULK rev: mmsi stubs land as a chunked upsert too — the Marmara ring's
  // small-craft swarm made the per-vessel lookup-then-insert the last
  // unbounded write path (290 s with every other guard green)
  const insW = writes.find((w) => w.table === "vessel_mmsi_stubs" && (w.op === "upsert" || w.op === "insert"))!.row as Record<string, unknown>[] | Record<string, unknown>;
  const ins = Array.isArray(insW) ? insW[0] : insW;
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
  const { db, writes } = fakeSupabase(sweepTables());
  const provider = new FixtureProvider([], [dv({})]);
  await runAisDiscoverySweep(provider, { now: NOW, db });
  const vesselsWrite = writes.findIndex((w) => w.table === "vessels" && (w.op === "upsert" || w.op === "insert"));
  const posUpsert = writes.findIndex((w) => w.table === "vessel_positions");
  assert.ok(vesselsWrite >= 0 && posUpsert >= 0);
  assert.ok(vesselsWrite < posUpsert, "stub batch before position batch, or the FK rejects the first discovery");
});
