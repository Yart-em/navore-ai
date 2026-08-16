/**
 * X42.20 — the discovery front: the sweep-geometry doctrine (WATCHED_BASINS
 * deleted), the order-owned reachability circle, the order-commissioned
 * sweep with fresh-coverage skip and T-5/T-2 re-sweeps, and the contact-lane
 * attachment with the owner-fleet pivot.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  circleTiles, uncoveredTiles, anchorsForRun, runAisDiscoverySweep, runCommissionedSweep, dueResweeps,
  emptySweepStats, SWEEP_MAX_AREAS_PER_RUN, COMMISSIONED_MAX_TILES_PER_RUN, type SweepGeometryRow,
} from "../lib/ais/sweep";
import { reachabilityRadiusNm, serviceSpeedKn, ensureReachRadius, REACH_MAX_NM, REACH_MIN_NM } from "../lib/ais/reachability";
import { laneForCandidate } from "../lib/engine/matching/lanes";
import { FixtureProvider, type DiscoveredVessel } from "../lib/ais/provider";
import { fakeSupabase } from "./fake-supabase";
import { greatCircleNm } from "../lib/engine/routing/geodesy";

const sweepSrc = readFileSync(new URL("../lib/ais/sweep.ts", import.meta.url), "utf8");
const reachSrc = readFileSync(new URL("../lib/ais/reachability.ts", import.meta.url), "utf8");
const dispatchSrc = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
const laneRouteSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8")
  // X43.1: the lane orchestration moved out of the Next route into this
  // engine module so chat executes the same path in-process; the route is
  // now a thin adapter and these pins follow the behaviour, not the door.
  + readFileSync(new URL("../app/api/workers/tonnage-lane/route.ts", import.meta.url), "utf8");
const ladderRouteSrc = readFileSync(new URL("../app/api/workers/operator-ladder/route.ts", import.meta.url), "utf8");
const sweepRouteSrc = readFileSync(new URL("../app/api/workers/ais-sweep/route.ts", import.meta.url), "utf8");
const migrationSrc = readFileSync(new URL("../supabase/migrations/0089_sweep_geometry.sql", import.meta.url), "utf8");

const NOW = new Date("2026-08-06T12:00:00Z");
const GEOM: SweepGeometryRow[] = [
  { kind: "port_circle", key: "constanta", label: "Constanța", lat: 44.2, lon: 28.7, radius_nm: 80, priority: 10, last_swept_at: null },
  { kind: "chokepoint", key: "gibraltar", label: "Gibraltar", lat: 35.95, lon: -5.6, radius_nm: 60, priority: 20, last_swept_at: null },
];

/* ── (f) the doctrine ── */

test("X42.20(f): no hardcoded area constant survives in lib/ais (grep-clean)", () => {
  const dir = fileURLToPath(new URL("../lib/ais/", import.meta.url));
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    // comments may NAME the dead constant (the doctrine notes do, on purpose) —
    // code may not use it (the ops-ledger tripwire's own convention)
    const src = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    assert.ok(!src.includes("WATCHED_BASINS"), `${f} still references the dead constant in CODE`);
    assert.ok(!/latMin:\s*\d/.test(src), `${f} carries a hardcoded basin box`);
  }
  assert.ok(!sweepSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").includes("allAnchors"), "the box-driven anchor list is gone");
});

test("X42.20(f): the doctrine table + seeds + provenance are in 0089 — coverage migrates, Atlantic Morocco is NEW", () => {
  assert.ok(migrationSrc.includes("create table if not exists sweep_geometry"));
  assert.ok(migrationSrc.includes("migrated-from-WATCHED_BASINS"), "the six basins' coverage re-enters as rows");
  assert.ok(migrationSrc.includes("atlantic-morocco"), "the Jorf Lasfar lesson is a seeded circle");
  assert.ok(migrationSrc.includes("last_swept_at"), "the fresh-coverage skip has its state column");
  assert.ok(migrationSrc.includes("reach_radius_nm") && migrationSrc.includes("sweep_log"), "the order row carries its circle + ledger");
});

test("X42.20(f): circleTiles covers a circle with ≤50nm tiles, every tile inside the radius", () => {
  const tiles = circleTiles({ key: "t", lat: 44.2, lon: 28.7, radius_nm: 80 });
  assert.ok(tiles.length >= 2, "an 80nm circle needs multiple 50nm tiles");
  for (const t of tiles) {
    assert.ok(greatCircleNm([44.2, 28.7], [t.lat, t.lon]) <= 80, `${t.key} outside the circle`);
    assert.ok(t.radiusNm <= 50, "the Datalastic cap");
  }
  const tiny = circleTiles({ key: "t2", lat: 35.95, lon: -5.6, radius_nm: 30 });
  assert.ok(tiny.length >= 1);
});

test("X42.20(f): an empty doctrine table sweeps NOTHING, named — never a silent ambient layer", async () => {
  const { db } = fakeSupabase({ sweep_geometry: [] });
  const provider = new FixtureProvider([], [{ imo: 9439566 } as DiscoveredVessel]);
  const stats = await runAisDiscoverySweep(provider, { now: NOW, db });
  assert.equal(stats.vessels_discovered, 0);
  assert.ok(stats.errors.some((e) => e.includes("sweep_geometry has no enabled rows")));
  assert.equal(stats.geometry_rows, 0);
});

test("X42.20(f): the standing sweep reads geometry rows and stamps last_swept_at", async () => {
  const { db, to } = fakeSupabase({ sweep_geometry: GEOM as unknown as Record<string, unknown>[] });
  const tile0 = anchorsForRun(GEOM.flatMap(circleTiles), SWEEP_MAX_AREAS_PER_RUN, NOW).sweep[0];
  const provider = new FixtureProvider([], [{
    imo: 9439566, mmsi: 271000001, name: "MV T", typeText: "Bulk Carrier", dwt: 56000,
    lat: tile0.lat, lon: tile0.lon, draughtM: null, destinationText: null, observedAt: "2026-08-06T09:00:00Z",
  }]);
  const stats = await runAisDiscoverySweep(provider, { now: NOW, db });
  assert.equal(stats.geometry_rows, 2);
  assert.ok(stats.basins_swept.length >= 1);
  assert.ok(stats.basins_swept[0].includes("constanta") || stats.basins_swept[0].includes("gibraltar"), "doctrine keys on the swept anchors");
  const stamp = to("sweep_geometry").find((w) => w.op === "update" && (w.row as { last_swept_at?: string }).last_swept_at);
  assert.ok(stamp, "the doctrine rows learn when they were swept (the commissioned skip reads it)");
});

/* ── (a) the reachability radius ── */

test("X42.20(a): the radius from laycan — ballast days × class speed, capped and floored, end-of-day cancelling", () => {
  const speed = serviceSpeedKn(null);
  const r = reachabilityRadiusNm({ laycan_to: "2026-08-18", vessel_class: null, now: NOW });
  assert.ok(!("error" in r));
  if (!("error" in r)) {
    // 12.5 days out (date-only cancelling is END-OF-DAY), minus the 2-day ops buffer
    assert.equal(r.ballast_days, 10.5);
    assert.equal(r.radius_nm, Math.round(10.5 * speed * 24));
    assert.equal(r.speed_kn, speed);
  }
  const far = reachabilityRadiusNm({ laycan_to: "2026-12-31", now: NOW });
  if (!("error" in far)) {
    assert.ok(far.radius_nm <= REACH_MAX_NM, "the ocean bound");
    assert.ok(far.notes.some((n) => n.includes("capped")));
  }
  const soon = reachabilityRadiusNm({ laycan_to: "2026-08-07", now: NOW });
  if (!("error" in soon)) {
    assert.equal(soon.radius_nm, REACH_MIN_NM, "prompt tonnage floors, named");
    assert.ok(soon.notes.some((n) => n.includes("floored") || n.includes("leaves under")));
  }
  assert.ok("error" in reachabilityRadiusNm({ laycan_to: "not-a-date" }), "an unparseable laycan is an error, never a guessed circle");
});

test("X42.20(a): ensureReachRadius recomputes only when the inputs moved", async () => {
  const { db, to } = fakeSupabase({ cargo_orders: [] });
  const order = { id: "o1", laycan_to: "2026-08-18", load_port: "NLRTM", terms: { vessel_class: null } };
  const first = await ensureReachRadius(db as never, order);
  assert.ok(first.recomputed && first.radius_nm != null);
  assert.equal(to("cargo_orders").filter((w) => w.op === "update").length, 1);

  // fresh stored value → no write
  const fresh = await ensureReachRadius(db as never, {
    ...order,
    reach_radius_nm: first.radius_nm,
    reach_inputs: { laycan_to: "2026-08-18", load_port: "NLRTM", vessel_class: null },
  });
  assert.equal(fresh.recomputed, false);
  assert.equal(to("cargo_orders").filter((w) => w.op === "update").length, 1, "no rewrite of a fresh circle");

  // a date change → recompute
  const moved = await ensureReachRadius(db as never, {
    ...order, laycan_to: "2026-08-25",
    reach_radius_nm: first.radius_nm,
    reach_inputs: { laycan_to: "2026-08-18", load_port: "NLRTM", vessel_class: null },
  });
  assert.ok(moved.recomputed, "a date edit is a new circle");
  assert.ok(moved.notes.some((n) => n.includes("recomputed")));
});

/* ── (b) the commissioned sweep ── */

test("X42.20(b): uncoveredTiles skips what a FRESH standing sweep covered — the order never re-buys it", () => {
  const orderTiles = circleTiles({ key: "order:o1", lat: 44.2, lon: 28.7, radius_nm: 80 });
  const freshDoctrine: SweepGeometryRow[] = [{ ...GEOM[0], last_swept_at: "2026-08-06T06:00:00Z" }];
  const { tiles, covered } = uncoveredTiles(orderTiles, freshDoctrine, NOW);
  assert.equal(tiles.length, 0, "every tile inside the fresh circle is covered");
  assert.equal(covered.length, orderTiles.length);

  const stale = uncoveredTiles(orderTiles, [{ ...GEOM[0], last_swept_at: "2026-08-01T06:00:00Z" }], NOW);
  assert.equal(stale.tiles.length, orderTiles.length, "a 5-day-old sweep covers nothing — it is bought again");
});

test("X42.20(b): the commissioned sweep tiles the order's circle, caps per run, rotates, and writes the ledger", async () => {
  const { db, to } = fakeSupabase({
    sweep_geometry: GEOM as unknown as Record<string, unknown>[],
    cargo_orders: [{ id: "o1" }],
  });
  const circle = { lat: 33.4, lon: -8.4, radius_nm: 500 }; // Jorf Lasfar area
  const tileSet = circleTiles({ key: "order:o1", ...circle });
  const provider = new FixtureProvider([], [{
    imo: 9666555, mmsi: 271000009, name: "MV JORF", typeText: "Bulk Carrier", dwt: 58000,
    lat: tileSet[0].lat, lon: tileSet[0].lon, draughtM: null, destinationText: null, observedAt: "2026-08-06T09:00:00Z",
  }]);
  // the pin FORCES partiality via opts.maxTiles: the cap default and the
  // artifact's land-dropped tile count both move (Jorf Lasfar 500 nm fell to
  // 113 tiles under a 200 cap on 2026-08-16 and the circle fit one slice) —
  // the semantic under test is the rate-bounded slice, not the constants
  const SLICE = 50;
  const r = await runCommissionedSweep(db as never, provider, {
    id: "o1", tenant_id: "t1", load_port: "MAJFL", laycan_to: "2026-08-18", terms: {},
  }, { kind: "register", now: NOW, maxTiles: SLICE });
  assert.ok(r.circle, "the circle exists (Jorf Lasfar is in the artifact)");
  assert.ok(r.tiles_total > SLICE, `the fixture forces partiality (tiles_total=${r.tiles_total}, notes: ${r.notes.join(" | ").slice(0, 300)}) — if this fails, shrink SLICE`);
  // X42.33(c): the slice is a RATE bound, never a credit guard — the chain
  // tiles the circle WHOLE, and a partial sweep never reads as complete
  assert.equal(r.swept.length, Math.min(SLICE, r.tiles_total - r.covered_fresh.length), "one rate-bounded slice");
  assert.equal(r.remaining, r.tiles_total - r.covered_fresh.length - r.swept.length, "the remainder is stated, not hidden");
  assert.ok(r.coverage_pct < 100, "a partial sweep NEVER reads as complete");
  assert.ok(r.notes.some((n) => n.includes("the chain continues")), "the coverage note names the chain");
  const logWrite = to("cargo_orders").find((w) => w.op === "update" && Array.isArray((w.row as { sweep_log?: unknown[] }).sweep_log));
  assert.ok(logWrite, "the ledger lands on the order row");
  const entry = (logWrite!.row as { sweep_log: { kind: string; discovered: number; coverage_pct?: number; remaining?: number }[] }).sweep_log[0];
  assert.equal(entry.kind, "register");
  assert.equal(entry.coverage_pct, r.coverage_pct, "the ledger carries the coverage truth");

  // the cursor: the chained slice takes the NEXT tiles — never a re-buy
  const r2 = await runCommissionedSweep(db as never, provider, {
    id: "o1", tenant_id: "t1", load_port: "MAJFL", laycan_to: "2026-08-18", terms: {},
    sweep_log: [{ kind: "register", tiles: r.swept }], reach_radius_nm: r.circle!.radius_nm,
    reach_inputs: { laycan_to: "2026-08-18", load_port: "MAJFL", vessel_class: null },
  }, { kind: "chain", now: NOW, maxTiles: SLICE });
  assert.ok(r2.swept.length > 0, "the chain keeps tiling");
  assert.ok(!r2.swept.some((k) => r.swept.includes(k)), "the cursor never re-buys a tile");
  assert.equal(r2.tiles_swept_total, r.swept.length + r2.swept.length, "cumulative truth");

  // and when the cursor says the circle is done, the chain stops at 100%
  const allSwept = [{ kind: "register", tiles: [...r.swept, ...r.deferred] }];
  const r3 = await runCommissionedSweep(db as never, provider, {
    id: "o1", tenant_id: "t1", load_port: "MAJFL", laycan_to: "2026-08-18", terms: {},
    sweep_log: allSwept, reach_radius_nm: r.circle!.radius_nm,
    reach_inputs: { laycan_to: "2026-08-18", load_port: "MAJFL", vessel_class: null },
  }, { kind: "chain", now: NOW });
  assert.equal(r3.swept.length, 0, "a complete circle sweeps nothing");
  assert.equal(r3.coverage_pct, 100);
});

test("X42.20(b)/X40.6: dueResweeps fires T-5 then T-2, each once, never past laycan", async () => {
  const mk = (laycanFrom: string, log: unknown[]) => ([{
    id: "o1", tenant_id: "t1", load_port: "NLRTM", laycan_from: laycanFrom, laycan_to: "2026-08-20",
    terms: {}, sweep_log: log, status: "active",
  }]);
  // 4 days out, no log → T-5 due
  let { db } = fakeSupabase({ cargo_orders: mk("2026-08-10", []) as never });
  let due = await dueResweeps(db as never, NOW);
  assert.deepEqual(due.map((d) => d.kind), ["T-5"]);
  // T-5 logged → nothing due at 4 days
  ({ db } = fakeSupabase({ cargo_orders: mk("2026-08-10", [{ kind: "T-5" }]) as never }));
  due = await dueResweeps(db as never, NOW);
  assert.equal(due.length, 0);
  // 1 day out with T-5 logged → T-2 due
  ({ db } = fakeSupabase({ cargo_orders: mk("2026-08-07", [{ kind: "T-5" }]) as never }));
  due = await dueResweeps(db as never, NOW);
  assert.deepEqual(due.map((d) => d.kind), ["T-2"]);
  // past laycan → nothing
  ({ db } = fakeSupabase({ cargo_orders: mk("2026-08-05", []) as never }));
  due = await dueResweeps(db as never, NOW);
  assert.equal(due.length, 0);
});

/* ── (d) the lane attachment + pivot ── */

const T_TENANT = "11111111-1111-4111-8111-111111111111";

test("X42.20(d): direct edges win; the owner-fleet pivot fires on ownership; zero lanes queue", async () => {
  // direct — X42.33(e): with a SENDABLE contact (channel_ids non-empty)
  let { db } = fakeSupabase({
    vessel_contacts: [{ tenant_id: T_TENANT, imo: 111, contact_id: "c1", company_id: "co1", access_kind: "direct_owner", sign: 1 }],
    contacts: [{ id: "c1", channel_ids: { email: [{ v: "owner@fleet.co" }] } }],
  });
  let lane = await laneForCandidate(db as never, T_TENANT, { imo: 111, name: "DIRECT" });
  assert.equal(lane.status, "direct");
  assert.deepEqual(lane.contact_ids, ["c1"]);

  // pivot: no direct on 222, but the owner's other hull (333) has an edge
  ({ db } = fakeSupabase({
    vessel_contacts: [{ tenant_id: T_TENANT, imo: 333, contact_id: "c9", company_id: "co9", access_kind: "via_broker", sign: 1 }],
    contacts: [{ id: "c9", channel_ids: { wa: [{ v: "+30..." }] } }],
    vessel_ownership: [
      { imo: 222, commercial_manager_imo: 555 },
      { imo: 333, commercial_manager_imo: 555 },
    ],
  }));
  lane = await laneForCandidate(db as never, T_TENANT, { imo: 222, name: "PIVOT" });
  assert.equal(lane.status, "owner-fleet");
  assert.equal(lane.pivot!.owner_imo, 555);
  assert.deepEqual(lane.pivot!.via_imos, [333]);
  assert.match(lane.note!, /X37.4 order/);

  // X42.33(e): a company-only edge (contact_id null — the LIMNOS class) is
  // company-known, NEVER "direct" — and an unsendable contact is no lane either
  ({ db } = fakeSupabase({
    vessel_contacts: [{ tenant_id: T_TENANT, imo: 444, contact_id: null, company_id: "co-limnos", access_kind: "via_broker", sign: 1 }],
  }));
  lane = await laneForCandidate(db as never, T_TENANT, { imo: 444, name: "LIMNOS" });
  assert.equal(lane.status, "company-known", "company on file, nobody to write to");
  assert.deepEqual(lane.company_ids, ["co-limnos"]);

  ({ db } = fakeSupabase({
    vessel_contacts: [{ tenant_id: T_TENANT, imo: 445, contact_id: "c-bare", company_id: "co-x", access_kind: "direct_owner", sign: 1 }],
    contacts: [{ id: "c-bare", channel_ids: { wa: [], email: [] } }],
  }));
  lane = await laneForCandidate(db as never, T_TENANT, { imo: 445, name: "BARE-CONTACT" });
  assert.equal(lane.status, "company-known", "a contact with zero channels is not sendable — the company carries the row");

  // nothing anywhere → enrichment-queued with the reason named
  ({ db } = fakeSupabase({ vessel_contacts: [], vessel_ownership: [] }));
  lane = await laneForCandidate(db as never, T_TENANT, { imo: 999, name: "COLD" });
  assert.equal(lane.status, "enrichment-queued");
  assert.match(lane.note!, /no direct lane/);
  // imo-less hulls queue from the name
  lane = await laneForCandidate(db as never, T_TENANT, { imo: null, name: "NAME-ONLY" });
  assert.equal(lane.status, "enrichment-queued");
});

/* ── wiring pins ── */

test("X42.20: the triggers are wired — register commissions, the lane attaches + enqueues, the ladder writes back", () => {
  assert.ok(dispatchSrc.includes("ensureReachRadius(db"), "register_order computes the circle");
  assert.ok(dispatchSrc.includes('fireWorker(ctx, "/api/workers/ais-sweep", { order_id: created.id, kind: "register" })'), "register commissions the sweep");
  assert.ok(laneRouteSrc.includes("attachLanes(db, tenant_id, lane.candidates)"), "the run attaches lanes");
  assert.ok(laneRouteSrc.includes("lane_status: laneOf(i).status"), "the status rides the candidate row");
  assert.ok(laneRouteSrc.includes('run_id: runId'), "the enqueue is tagged with the run id");
  assert.ok(ladderRouteSrc.includes("run_id: z.string().uuid().optional()"), "the ladder accepts the tag");
  assert.ok(ladderRouteSrc.includes('from("matching_candidates")'), "the writeback flows results back to the run's rows");
  assert.ok(sweepRouteSrc.includes("runCommissionedSweep") && sweepRouteSrc.includes("dueResweeps"), "the worker runs order mode + the cron's due-scan");
  assert.ok(reachSrc.includes("CLASS_PRESET"), "the class service speed is the X40 preset's, never a new constant");
});
