/**
 * X50.1 — STANDING BASIN BOARDS: the market plane, materialized per basin.
 * The pins:
 *
 *   1. THE BOARD READ — readBasinBoard assembles the basin's warm surface
 *      from the layers that already exist (basin_fleets membership, latest
 *      positions per hull, vessels statics/type tags, dest_resolutions,
 *      vessel_contacts), states freshness PER LAYER, and the counters are
 *      exact. Warmth is never fabricated: the newest member fix must be
 *      inside the X50.3 position SLA (POSITION_SLA_MS).
 *   2. COLD IS LOUD — an unknown basin key, an unwatched basin, a memberless
 *      book, a stale positions layer and a FAILED positions read all read as
 *      cold with the reason named; none of them pretends warmth.
 *   3. THE LANE CONSULT — a warm basin's circle is never tiled by the
 *      commission (ZERO vendor buys, stub-counted) and the ledger says so;
 *      a cold basin falls back to the commission path exactly.
 *   4. THE GOLDEN-RECALL DISCIPLINE — the board serves the same hulls the
 *      circle read would: boardCaptureRows on a warm board equals the
 *      latest-per-hull in-capture set of the same fixture positions.
 *   5. THE BOARD IS THE INPUT, NEVER THE VERDICT — the lane's own band
 *      filter (applyBandFilter, the extracted S3 seam) drops a
 *      band-mismatched hull the board served, and drops the unsized one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readBasinBoard, boardCaptureRows } from "../lib/ais/basin-board";
import { runCommissionedSweep, circleTiles, POSITION_SLA_MS } from "../lib/ais/sweep";
import { applyBandFilter } from "../lib/engine/matching/lane-run";
import { inCaptureSet, type CaptureCircle } from "../lib/ais/isochrone";
import { FixtureProvider } from "../lib/ais/provider";
import { fakeSupabase } from "./fake-supabase";

const NOW = new Date("2026-08-23T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();
const H = 3600_000, D = 86_400_000;

/* the black_sea basin anchor (43.5, 34.0, extent 600 — ISOCHRONE_BASINS);
   the fixture's watched circles sit inside the extent, dakar far outside */
const GEOM = [
  { kind: "port_circle", key: "constanta", label: "Constanța roads", lat: 44.2, lon: 28.7, radius_nm: 80, enabled: true, priority: 20, last_swept_at: null },
  { kind: "port_circle", key: "novorossiysk", label: "Novorossiysk / Taman", lat: 44.7, lon: 37.8, radius_nm: 80, enabled: true, priority: 30, last_swept_at: null },
  { kind: "port_circle", key: "dakar-approaches", label: "Dakar approaches", lat: 14.4, lon: -17.6, radius_nm: 90, enabled: true, priority: 50, last_swept_at: null },
];

function warmFixture() {
  return {
    sweep_geometry: GEOM,
    basin_fleets: [
      // 9000001 sails both circles — the union: earliest first_seen, latest last_seen, sightings summed
      { basin_key: "constanta", imo: 9000001, first_seen: "2026-08-01T00:00:00.000Z", last_seen: iso(1 * H), sightings: 5, statics_state: "sized" },
      { basin_key: "novorossiysk", imo: 9000001, first_seen: "2026-07-20T00:00:00.000Z", last_seen: iso(0.5 * H), sightings: 3, statics_state: "sized" },
      { basin_key: "constanta", imo: 9000002, first_seen: "2026-08-02T00:00:00.000Z", last_seen: iso(2 * H), sightings: 4, statics_state: "sized" },
      { basin_key: "constanta", imo: 9000003, first_seen: "2026-08-03T00:00:00.000Z", last_seen: iso(10 * D), sightings: 2, statics_state: "unknown" },
      { basin_key: "novorossiysk", imo: 9000004, first_seen: "2026-08-10T00:00:00.000Z", last_seen: iso(1 * D), sightings: 1, statics_state: "vendor_miss" },
      // a hull in the FAR circle's book — never part of this basin's board
      { basin_key: "dakar-approaches", imo: 9000009, first_seen: "2026-08-01T00:00:00.000Z", last_seen: iso(1 * H), sightings: 9, statics_state: "sized" },
    ],
    vessel_positions: [
      // 9000001: two fixes — the latest-per-hull rule picks the 1 h one
      { imo: 9000001, lat: 43.8, lon: 33.2, draught_m: 7.5, destination_text: "CONSTANTA", observed_at: iso(2 * D) },
      { imo: 9000001, lat: 43.8, lon: 33.2, draught_m: 7.5, destination_text: "CONSTANTA", observed_at: iso(1 * H) },
      { imo: 9000002, lat: 46.5, lon: 31.0, draught_m: 6.1, destination_text: null, observed_at: iso(2 * H) },
      // 9000003: inside the 14 d window, stale against the 3 h SLA
      { imo: 9000003, lat: 43.6, lon: 34.1, draught_m: null, destination_text: "GIB FOR ORDERS", observed_at: iso(10 * D) },
      // 9000004: her ONLY fix is 20 d old — outside the read window; she reads unpositioned
      { imo: 9000004, lat: 44.6, lon: 37.7, draught_m: null, destination_text: null, observed_at: iso(20 * D) },
    ],
    vessels: [
      { imo: 9000001, name: "BOARD QUEEN", dwt: 35000, built_year: 2010, summer_draft_m: 10.5, vessel_class: "supramax", type_text: "Dry Cargo", type_specific: "Bulk Carrier" },
      { imo: 9000002, name: "BOARD KING", dwt: 28000, built_year: 2012, summer_draft_m: 9.8, vessel_class: "supramax", type_text: "Dry Cargo", type_specific: "Bulk Carrier" },
      { imo: 9000003, name: "BOARD KNIGHT", dwt: null, built_year: null, summer_draft_m: null, vessel_class: null, type_text: null, type_specific: null },
      // 9000004: no registry row at all
    ],
    dest_resolutions: [
      { normalized_text: "constanta", code: "ROCND", lat: 44.17, lon: 28.65, purpose: "discharge_or_loading", reason: null, resolved_by: "model", model_id: "m", created_at: iso(5 * D) },
    ],
    vessel_contacts: [
      { imo: 9000001, tenant_id: "t1", last_seen_at: iso(3 * D) },
      { imo: 9000002, tenant_id: "t2", last_seen_at: iso(1 * D) }, // another tenant's — not t1's counter
    ],
  };
}

/* ── 1 · the board read ────────────────────────────────────────────────── */

test("X50.1: a warm board assembles from the warm layers — freshness stated per layer, counters exact", async () => {
  const { db } = fakeSupabase(warmFixture());
  const board = await readBasinBoard(db as never, "black_sea", { now: NOW, tenantId: "t1" });

  assert.equal(board.warm, true, "members in the book + the newest fix inside the SLA = warm");
  assert.equal(board.cold_reason, null);
  assert.deepEqual([...board.watched_circles].sort(), ["constanta", "novorossiysk"], "the extent bridge names the watched circles — dakar stays out");

  // the counters the lane needs — exact
  assert.equal(board.counters.members, 4, "the book's full count, dakar's hull excluded");
  assert.equal(board.counters.positioned, 3, "9000004's only fix is 20 d old — outside the window, never positioned");
  assert.equal(board.counters.sized, 2, "registry dwt on 9000001 + 9000002");
  assert.equal(board.counters.with_contacts, 1, "tenant-scoped: only 9000001 has a t1 contact row");
  assert.equal(board.counters.dest_resolved, 1, "CONSTANTA resolves via the permanent cache; GIB FOR ORDERS does not");

  // freshness per layer, stated
  assert.equal(board.layers.positions.fresh_within_sla, 2, "the 1 h and 2 h fixes are inside the 3 h SLA; the 10 d one is not");
  assert.equal(board.layers.positions.freshest_at, iso(1 * H));
  assert.equal(board.layers.positions.age_ms, 1 * H);
  assert.equal(board.layers.membership.rows, 4);
  assert.equal(board.layers.membership.freshest_at, iso(0.5 * H), "the union's newest last_seen");
  assert.equal(board.layers.statics.coverage_pct, 50, "2 of 4 served members sized");
  assert.equal(board.layers.dest.texts, 2);
  assert.equal(board.layers.dest.resolved, 1);

  // the membership union across watched circles
  const m1 = board.members.find((m) => m.imo === 9000001)!;
  assert.equal(m1.sightings, 8, "sightings summed across the two circles");
  assert.equal(m1.first_seen, "2026-07-20T00:00:00.000Z", "earliest first_seen wins");
  assert.equal(m1.last_seen, iso(0.5 * H), "latest last_seen wins");
  assert.equal(m1.position!.observed_at, iso(1 * H), "latest fix per hull — the 2 d fix never wins");
  assert.equal(m1.dest?.code, "ROCND");
  assert.equal(m1.statics?.dwt, 35000);
  assert.equal(m1.contacts, 1);
  const m4 = board.members.find((m) => m.imo === 9000004)!;
  assert.equal(m4.position, null, "a fix older than the read window is not a position the board serves");
  assert.equal(m4.statics, null, "no registry row — the book's vendor_miss, honest");
  assert.ok(!board.members.some((m) => m.imo === 9000009), "the far circle's hull never enters this basin's board");
  assert.ok(board.notes.some((n) => n.includes("WARM")), "the warmth verdict is stated on the notes");
});

test("X50.1: the contacts counter is tenant-scoped when the lane's tenant is passed, platform-wide otherwise", async () => {
  const { db } = fakeSupabase(warmFixture());
  const tenant = await readBasinBoard(db as never, "black_sea", { now: NOW, tenantId: "t1" });
  assert.equal(tenant.counters.with_contacts, 1);
  const platform = await readBasinBoard(db as never, "black_sea", { now: NOW });
  assert.equal(platform.counters.with_contacts, 2, "no tenant filter — both desks' rows count");
});

/* ── 2 · cold is loud ──────────────────────────────────────────────────── */

test("X50.1: a stale positions layer makes the basin COLD — the SLA breach is named", async () => {
  const fx = warmFixture();
  for (const p of fx.vessel_positions) p.observed_at = iso(5 * H); // every fix outside the 3 h SLA, inside the 14 d window
  fx.vessel_positions = fx.vessel_positions.filter((p) => p.imo !== 9000004); // the 20 d fix stays out of the window either way
  const { db } = fakeSupabase(fx);
  const board = await readBasinBoard(db as never, "black_sea", { now: NOW });
  assert.equal(board.warm, false);
  assert.match(board.cold_reason ?? "", /position SLA/, "the staleness that made it cold is named");
  assert.equal(board.counters.positioned, 3, "the cold board still carries what it read — the caller sees the whole truth");
});

test("X50.1: a memberless book is COLD and says the first build is the commission's", async () => {
  const { db } = fakeSupabase({ sweep_geometry: GEOM, basin_fleets: [], vessel_positions: [], vessels: [], dest_resolutions: [], vessel_contacts: [] });
  const board = await readBasinBoard(db as never, "black_sea", { now: NOW });
  assert.equal(board.warm, false);
  assert.match(board.cold_reason ?? "", /NO members/);
  assert.equal(board.counters.members, 0);
});

test("X50.1: an unwatched basin is COLD — no enabled circle inside the extent", async () => {
  const { db } = fakeSupabase({ sweep_geometry: [], basin_fleets: [], vessel_positions: [], vessels: [], dest_resolutions: [], vessel_contacts: [] });
  const board = await readBasinBoard(db as never, "black_sea", { now: NOW });
  assert.equal(board.warm, false);
  assert.match(board.cold_reason ?? "", /no enabled sweep_geometry circle/);
});

test("X50.1: an unknown basin key is COLD — no board stands on an unnamed sea", async () => {
  const { db } = fakeSupabase({});
  const board = await readBasinBoard(db as never, "pacific_void", { now: NOW });
  assert.equal(board.warm, false);
  assert.match(board.cold_reason ?? "", /not in the X49.2 basin vocabulary/);
});

test("X50.1: a failed positions read is COLD — warmth is never fabricated off a blind read", async () => {
  const { db } = fakeSupabase(warmFixture(), { errors: { vessel_positions: { message: "connection reset" } } });
  const board = await readBasinBoard(db as never, "black_sea", { now: NOW });
  assert.equal(board.warm, false);
  assert.match(board.cold_reason ?? "", /vessel_positions read failed: connection reset/);
});

/* ── 3 · the lane consult: warm rides, cold falls back ─────────────────── */

const REACH_DOC = {
  version: 1 as const, computed_at: iso(1 * D), source: "isochrone" as const, complete: true,
  pol: { lat: 33.4, lon: -8.4, label: "MAJFL" },
  cancelling: "2026-08-30", budget_nm: 5000, speed_kn: 12, load_slack_days: 2,
  legs: { bought: 0, cache: 41, failed: [] as string[] },
  inputs: { laycan_to: "2026-08-30", load_port: "MAJFL", vessel_class: null },
  basins: [
    { basin: "black_sea", label: "Black Sea", center: { lat: 43.5, lon: 34.0 }, radius_nm: 100, remaining_budget_nm: 91, dist_nm: 4900, toll_nm: 0, via: ["bosphorus"], extent_nm: 600 },
    { basin: "marmara", label: "Sea of Marmara", center: { lat: 40.85, lon: 28.4 }, radius_nm: 60, remaining_budget_nm: 55, dist_nm: 4940, toll_nm: 5, via: ["bosphorus"], extent_nm: 90 },
  ],
  notes: [] as string[],
};

function commissionFixture() {
  return fakeSupabase({
    sweep_geometry: [],
    cargo_orders: [{
      id: "o1", tenant_id: "t1", load_port: "MAJFL", laycan_to: "2026-08-30", terms: {}, sweep_log: [],
      reach_radius_nm: 100,
      reach_inputs: { laycan_to: "2026-08-30", load_port: "MAJFL", vessel_class: null },
      reach_basins: REACH_DOC,
    }],
    vessel_positions: [],
  });
}

test("X50.1: the commission buys ZERO tiles for a warm basin and tiles the cold one — stub-counted, ledger-named", async () => {
  const { db, to } = commissionFixture();
  const provider = new FixtureProvider([], []);
  const bought: string[] = [];
  const orig = provider.areaSweep.bind(provider);
  provider.areaSweep = async (a) => { bought.push(a.basin); return orig(a); };

  const r = await runCommissionedSweep(db as never, provider, {
    id: "o1", tenant_id: "t1", load_port: "MAJFL", laycan_to: "2026-08-30", terms: {}, sweep_log: [],
    reach_radius_nm: 100,
    reach_inputs: { laycan_to: "2026-08-30", load_port: "MAJFL", vessel_class: null },
    reach_basins: REACH_DOC,
  } as never, { kind: "lane-inline", now: NOW, route: (async () => null) as never, warmBasins: ["black_sea"] });

  const marmaraTiles = circleTiles({ key: "order:o1:marmara", lat: 40.85, lon: 28.4, radius_nm: 60 });
  assert.ok(marmaraTiles.length > 0, "the cold basin's circle actually tiles");
  assert.ok(!bought.includes("order:o1:black_sea"), "ZERO fresh sweep buys for the warm basin");
  assert.equal(bought.length, marmaraTiles.length, "the cold basin is tiled exactly as today — the commission path, unchanged");
  assert.ok(bought.every((b) => b === "order:o1:marmara"), "every buy is cold water");

  assert.ok(r.notes.some((n) => n.includes("X50.1") && n.includes("black_sea")), "the warm ride is named on the run notes");
  const bs = r.basins!.find((b) => b.basin === "black_sea")!;
  assert.equal(bs.warm, true, "the result marks the basin warm");
  assert.equal(bs.tiles, 0, "and zero tiles tiled for it");
  const mm = r.basins!.find((b) => b.basin === "marmara")!;
  assert.equal(mm.warm, undefined);
  assert.equal(mm.tiles, marmaraTiles.length);
  assert.equal(r.coverage_pct, 100, "the cold water is fully tiled — the warm basin was never in the denominator");
  const logWrite = to("cargo_orders").find((w) => w.op === "update" && Array.isArray((w.row as { sweep_log?: unknown[] }).sweep_log));
  const entry = (logWrite!.row as { sweep_log: { warm_basins?: string[]; capture?: string }[] }).sweep_log[0];
  assert.deepEqual(entry.warm_basins, ["black_sea"], "the ledger says which basins rode the board");
  assert.equal(entry.capture, "basins");
});

test("X50.1: without the consult the SAME order commissions both basins — the cold fallback is today's path exactly", async () => {
  const { db } = commissionFixture();
  const provider = new FixtureProvider([], []);
  const bought: string[] = [];
  const orig = provider.areaSweep.bind(provider);
  provider.areaSweep = async (a) => { bought.push(a.basin); return orig(a); };

  const r = await runCommissionedSweep(db as never, provider, {
    id: "o1", tenant_id: "t1", load_port: "MAJFL", laycan_to: "2026-08-30", terms: {}, sweep_log: [],
    reach_radius_nm: 100,
    reach_inputs: { laycan_to: "2026-08-30", load_port: "MAJFL", vessel_class: null },
    reach_basins: REACH_DOC,
  } as never, { kind: "lane-inline", now: NOW, route: (async () => null) as never });

  assert.ok(bought.includes("order:o1:black_sea"), "no consult → the basin is tiled (the pre-X50.1 path, intact)");
  assert.ok(bought.includes("order:o1:marmara"));
  assert.equal(r.basins!.every((b) => b.warm === undefined), true, "no warm marks without the consult");
});

/* ── 4 · the golden-recall discipline ──────────────────────────────────── */

test("X50.1: the board serves the SAME hulls the circle read would — latest-per-hull, in-capture, no more and no less", async () => {
  const fx = warmFixture();
  const { db } = fakeSupabase(fx);
  const board = await readBasinBoard(db as never, "black_sea", { now: NOW });
  assert.equal(board.warm, true);
  const capture: CaptureCircle[] = [{ lat: 43.5, lon: 34.0, radius_nm: 150, basin: "black_sea" }];

  const served = boardCaptureRows(board, capture);
  const servedByImo = new Map(served.map((r) => [r.imo, r]));

  // the reference: the radial/circle read's own semantics over the same
  // fixture — latest fix per hull inside the read window, admitted by the
  // SAME capture-union authority (inCaptureSet)
  const ref = new Map<number, { observed_at: string }>();
  for (const p of fx.vessel_positions) {
    const t = Date.parse(p.observed_at);
    if (t < NOW.getTime() - 336 * H) continue;
    if (!inCaptureSet(capture, p.lat, p.lon)) continue;
    const prev = ref.get(p.imo);
    if (prev && p.observed_at <= prev.observed_at) continue;
    ref.set(p.imo, { observed_at: p.observed_at });
  }
  assert.ok(ref.has(9000001) && ref.has(9000003) && !ref.has(9000002) && !ref.has(9000004), "the fixture's reference set is the two in-capture hulls");
  assert.deepEqual([...servedByImo.keys()].sort(), [...ref.keys()].sort(), "the board's served set IS the circle read's set");
  for (const [imo, r] of servedByImo) {
    assert.equal(r.observed_at, ref.get(imo)!.observed_at, `IMO ${imo}: the board serves the same LATEST fix`);
  }
});

/* ── 5 · the board is the input, never the verdict ─────────────────────── */

test("X50.1: a band-mismatched hull on a WARM board still drops — the lane's own S3 filter judges board-served rows", async () => {
  const fx = {
    sweep_geometry: GEOM,
    basin_fleets: [
      { basin_key: "constanta", imo: 9000101, first_seen: iso(30 * D), last_seen: iso(1 * H), sightings: 3, statics_state: "sized" },
      { basin_key: "constanta", imo: 9000102, first_seen: iso(30 * D), last_seen: iso(1 * H), sightings: 3, statics_state: "sized" },
      { basin_key: "constanta", imo: 9000103, first_seen: iso(30 * D), last_seen: iso(1 * H), sightings: 3, statics_state: "unknown" },
    ],
    vessel_positions: [
      { imo: 9000101, lat: 43.6, lon: 34.0, draught_m: 7.0, destination_text: null, observed_at: iso(1 * H) },
      { imo: 9000102, lat: 43.7, lon: 34.1, draught_m: 12.0, destination_text: null, observed_at: iso(1 * H) },
      { imo: 9000103, lat: 43.8, lon: 34.2, draught_m: null, destination_text: null, observed_at: iso(1 * H) },
    ],
    vessels: [
      { imo: 9000101, name: "BOARD FIT", dwt: 35000, built_year: 2011, summer_draft_m: 10.2, vessel_class: "supramax", type_text: "Dry Cargo", type_specific: "Bulk Carrier" },
      { imo: 9000102, name: "BOARD HEAVY", dwt: 120000, built_year: 2015, summer_draft_m: 15.0, vessel_class: "capesize", type_text: "Dry Cargo", type_specific: "Bulk Carrier" },
      { imo: 9000103, name: "BOARD MYSTERY", dwt: null, built_year: null, summer_draft_m: null, vessel_class: null, type_text: null, type_specific: null },
    ],
    dest_resolutions: [],
    vessel_contacts: [],
  };
  const { db } = fakeSupabase(fx);
  const board = await readBasinBoard(db as never, "black_sea", { now: NOW });
  assert.equal(board.warm, true);
  const capture: CaptureCircle[] = [{ lat: 43.5, lon: 34.0, radius_nm: 150, basin: "black_sea" }];

  // the board serves ALL THREE — no band awareness in the board, by design
  const rows = boardCaptureRows(board, capture);
  assert.deepEqual(rows.map((r) => r.imo).sort(), [9000101, 9000102, 9000103], "the board serves rows, never judgments — the 120k hull rides too");

  // the lane's merge (its own shapes), then the lane's own S3 seam
  const vendorRows = new Map<number, unknown>();
  const sweptPos = new Map<number, unknown>();
  for (const r of rows) {
    sweptPos.set(r.imo, { lat: r.lat, lon: r.lon, draught_m: r.draught_m, destination_text: r.destination_text, observed_at: r.observed_at });
    vendorRows.set(r.imo, { imo: r.imo });
  }
  const registryByImo = new Map(board.members.map((m) => [m.imo, { name: m.statics?.name ?? `IMO ${m.imo}`, dwt: m.statics?.dwt ?? null }]));
  const { bandDropped, unsizedHulls, edgeKept } = applyBandFilter(vendorRows, sweptPos, registryByImo, { min_dwt: 28000, max_dwt: 40000 });

  assert.deepEqual([...vendorRows.keys()], [9000101], "only the in-band hull survives — board-served rows answer to the band exactly like swept rows");
  assert.ok(bandDropped.some((l) => l.includes("BOARD HEAVY") && l.includes("120000")), "the band mismatch is dropped and NAMED");
  assert.ok(unsizedHulls.some((l) => l.includes("BOARD MYSTERY")), "the unsized hull is a named vendor miss, never silently kept");
  assert.equal(edgeKept.length, 0);
});

test("X50.1: the SLA constant is imported, not restated — the board's warmth horizon IS X50.3's", () => {
  assert.equal(POSITION_SLA_MS, 3 * 3600_000);
});
