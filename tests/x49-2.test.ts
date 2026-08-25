/**
 * X49.2 — capture becomes a basin-budget isochrone, not radial traces
 * (TIRYANDAFIL, 2026-08-13). The radial circle (X42.20a) under-reached
 * through chokepoints (a 10-day Tuapse window must sweep through Suez into
 * the northern Red Sea — a northbound hull off Jeddah makes the cancelling;
 * a radial circle from Tuapse never buys there) and over-swept behind land
 * barriers. The replacement: a shortest-path DISTANCE FIELD over the
 * chokepoint graph — Dijkstra from the POL with budget
 * D = class_speed × (cancelling − now − load_slack), the X49.1 time tolls
 * charged as distance once per path, and ONE sweep circle per basin whose
 * remaining budget is positive (radius = min(remaining × 1.1, extent)).
 *
 * The pinned walk below (the doctrine constants: supramax service speed
 * 13.5 kn, so the 10-day window's 8 ballast days give D = 2,592 nm; tolls
 * suez 1.0 d = 324 nm, bosphorus/kerch 0.5 d = 162 nm):
 *
 *   black_sea  260 +   0 =   260 → remaining 2,332 → radius 600 (extent-capped)
 *   azov       195 + 162 =   357 → remaining 2,235 → radius 160 (via kerch, toll ONCE)
 *   marmara    590 + 162 =   752 → remaining 1,840 → radius  90 (via bosphorus)
 *   aegean     840 + 162 = 1,002 → remaining 1,590 → radius 220
 *   adriatic 1,360 + 162 = 1,522 → remaining 1,070 → radius 360 (via bosphorus→otranto)
 *   east_med 1,080 + 162 = 1,242 → remaining 1,350 → radius 540 (extent — re-measured to the basin's OWN eastern shore, golden-QA loop 7: the 420 cap sat below Beirut's 498)
 *   central_med 1,700 + 162 = 1,862 → remaining 730 → radius 210 (via bosphorus — the loop-7 basin: the Malta channel's own circle)
 *   west_med 1,860 + 162 = 2,022 → remaining   570 → radius 500 (via sicily; extent re-measured to the Gibraltar water, loop 7)
 *   red_sea  1,790 + 486 = 2,276 → remaining   316 → radius 348 (via SUEZ — the acceptance)
 *   arabian_sea / gulf / n_europe / baltic / w_africa / bay_of_bengal:
 *   budget exhausted (3,392–5,376 all-in vs 2,592) — China/Bangladesh-class
 *   far basins never enter. (The X52.9.4 Americas basins — us_gulf, us_east,
 *   n_brazil, w_s_america — sit in the same excluded set from Tuapse; their
 *   anchors and corridor legs are pinned in tests/x52-9.test.ts.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ISOCHRONE_BASINS, ISOCHRONE_CHOKEPOINTS, ISOCHRONE_STATIC_EDGES, ISOCHRONE_POL_BASIN_SPOKES,
  budgetWalk, computeReachBasins, ensureReachBasins, inCaptureSet, orderCaptureCircles, readReachBasins,
  type IsochroneRouteFn, type ReachBasinsDoc,
} from "../lib/ais/isochrone";
import { CHOKEPOINT_TOLLS } from "../lib/engine/matching/sea-gate";
import { serviceSpeedKn, reachabilityRadiusNm, REACH_OPS_BUFFER_DAYS } from "../lib/ais/reachability";
import { circleTiles, runCommissionedSweep } from "../lib/ais/sweep";
import { FixtureProvider, type DiscoveredVessel } from "../lib/ais/provider";
import { fakeSupabase } from "./fake-supabase";
import { greatCircleNm } from "../lib/engine/routing/geodesy";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const NOW = new Date("2026-08-13T00:00:00.000Z");
const TUAPSE = { lat: 44.1, lon: 39.08 };

const SPEED = serviceSpeedKn(null); // the X40 supramax preset's ballast-full service speed
const TOLL_NM_PER_DAY = SPEED * 24;
// date-only cancelling is END-OF-DAY (the funnel's convention): "2026-08-22"
// reads as 2026-08-23T00:00Z — exactly 10 days out — less the 2 d load slack
const BALLAST_D = 10 - REACH_OPS_BUFFER_DAYS;
const D = Math.round(BALLAST_D * SPEED * 24);

/* ── the fixture graph: every leg the walk asks for, table-driven ────── */

const NODE = new Map<string, string>(); // "lat,lon" → node key
for (const c of ISOCHRONE_CHOKEPOINTS) NODE.set(`${c.lat},${c.lon}`, c.key);
for (const b of ISOCHRONE_BASINS) NODE.set(`${b.lat},${b.lon}`, b.key);
NODE.set(`${TUAPSE.lat},${TUAPSE.lon}`, "pol");

// waypoints are [lon, lat] pairs; the strait boxes catch what they cross
const BOSPORUS_WP: [number, number] = [29.10, 41.10];
const SUEZ_WP: [number, number] = [32.35, 30.60];
const KERCH_WP: [number, number] = [36.70, 45.40];

const LEG_NM: Record<string, { nm: number; wp?: [number, number][] }> = {
  // the POL's spokes (7 chokepoints + the 2 nearest basins)
  "pol|bosphorus": { nm: 540, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP] },
  "pol|kerch": { nm: 150, wp: [[TUAPSE.lon, TUAPSE.lat], KERCH_WP] },
  "pol|suez": { nm: 1230, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, SUEZ_WP] },
  "pol|gibraltar": { nm: 1980, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, [-5.60, 35.95]] },
  "pol|otranto": { nm: 1240, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, [19.00, 40.20]] },
  "pol|sicily": { nm: 1520, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, [11.00, 37.30]] },
  "pol|hormuz": { nm: 3300, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, SUEZ_WP, [56.30, 26.55]] },
  "pol|black_sea": { nm: 260, wp: [[TUAPSE.lon, TUAPSE.lat], [34.00, 43.50]] },
  "pol|azov": { nm: 200, wp: [[TUAPSE.lon, TUAPSE.lat], KERCH_WP, [37.00, 46.00]] },
  // the static corridors
  "black_sea|bosphorus": { nm: 330 },
  "black_sea|kerch": { nm: 180 },
  "kerch|azov": { nm: 45 },
  "bosphorus|marmara": { nm: 50 },
  "marmara|aegean": { nm: 250 },
  "aegean|east_med": { nm: 240 },
  "aegean|otranto": { nm: 340 },
  "east_med|otranto": { nm: 500 },
  "otranto|adriatic": { nm: 180 },
  "east_med|sicily": { nm: 790 },
  // golden-QA loop 7: the central Med's corridors (the Malta-channel basin's
  // legs) — sea-nm per the fixture's own scale
  "east_med|central_med": { nm: 620 },
  "central_med|sicily": { nm: 190 },
  "central_med|west_med": { nm: 500 },
  "sicily|west_med": { nm: 340 },
  "west_med|gibraltar": { nm: 540 },
  "gibraltar|w_africa": { nm: 1650 },
  "gibraltar|n_europe": { nm: 1250 },
  "n_europe|baltic": { nm: 800 },
  "east_med|suez": { nm: 470 },
  "suez|red_sea": { nm: 560 },
  "red_sea|arabian_sea": { nm: 1550 },
  "arabian_sea|hormuz": { nm: 700 },
  "hormuz|gulf": { nm: 250 },
  "arabian_sea|bay_of_bengal": { nm: 1550 },
  // X52.9.4: the Americas — the POL's spokes to the three new gates (out of
  // the Black Sea, so Bosphorus rides the waypoints) and the new corridors
  "pol|florida": { nm: 5600, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, [-81.50, 24.50]] },
  "pol|yucatan": { nm: 6250, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, [-85.90, 21.80]] },
  "pol|panama": { nm: 7600, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, [-79.90, 9.35]] },
  "gibraltar|us_east": { nm: 3350 },
  "us_east|florida": { nm: 850 },
  "florida|us_gulf": { nm: 700 },
  "us_gulf|yucatan": { nm: 650 },
  "yucatan|n_brazil": { nm: 2750 },
  "n_brazil|w_africa": { nm: 1900 },
  "yucatan|panama": { nm: 1150 },
  "panama|w_s_america": { nm: 1550 },
};

function nodeOf(p: { lat: number; lon: number }): string {
  const k = NODE.get(`${p.lat},${p.lon}`);
  assert.ok(k, `fixture graph: no node at ${p.lat},${p.lon} — the walk asked for a leg the table never heard of`);
  return k;
}

/** the legs map for budgetWalk direct; every leg resolves, endpoints carry
 *  the default [from,to] waypoints unless the table says otherwise */
function fixtureLegs(): Map<string, { nm: number; waypoints: [number, number][] | null }> {
  const coords = new Map<string, { lat: number; lon: number}>();
  coords.set("pol", TUAPSE);
  for (const c of ISOCHRONE_CHOKEPOINTS) coords.set(c.key, c);
  for (const b of ISOCHRONE_BASINS) coords.set(b.key, b);
  const out = new Map<string, { nm: number; waypoints: [number, number][] | null }>();
  for (const [key, leg] of Object.entries(LEG_NM)) {
    const [a, b] = key.split("|");
    out.set(key, { nm: leg.nm, waypoints: leg.wp ?? [[coords.get(a)!.lon, coords.get(a)!.lat], [coords.get(b)!.lon, coords.get(b)!.lat]] });
  }
  return out;
}

/** the route seam fixture — the strict table, no silent defaults: an
 *  unlisted leg is a test bug, not a corridor estimate */
function fixtureRoute(calls?: string[]): IsochroneRouteFn {
  return async (from, to) => {
    const a = nodeOf(from), b = nodeOf(to);
    calls?.push(`${a}|${b}`);
    const leg = LEG_NM[`${a}|${b}`] ?? LEG_NM[`${b}|${a}`];
    assert.ok(leg, `fixture graph: no leg ${a}|${b}`);
    const coords = { a: from, b: to };
    return {
      nm: leg.nm,
      waypoints: leg.wp ?? [[coords.a.lon, coords.a.lat], [coords.b.lon, coords.b.lat]],
      source: "datalastic" as const,
    };
  };
}

const SUEZ_TOLL = CHOKEPOINT_TOLLS.find((t) => t.key === "suez")!.days;
const BOSPHORUS_TOLL = CHOKEPOINT_TOLLS.find((t) => t.key === "bosphorus")!.days;
const KERCH_TOLL = CHOKEPOINT_TOLLS.find((t) => t.key === "kerch")!.days;

/* ── the acceptance: Tuapse sweeps THROUGH SUEZ into the Red Sea ─────── */

test("X49.2 acceptance: a 10-day-window Tuapse order sweeps THROUGH Suez into the northern Red Sea — and China/Bangladesh-class far basins never enter", async () => {
  assert.equal(SPEED, 13.5, "the doctrine constant these numbers are pinned against (supramax ballast-full service speed)");
  assert.equal(D, 2592, "D = 8 ballast days × 13.5 kn × 24 — the reachability module's own arithmetic");
  const { doc, notes } = await computeReachBasins({
    pol: { ...TUAPSE, label: "RUTUA" },
    laycan_to: "2026-08-22",
    vessel_class: null,
    now: NOW,
    route: fixtureRoute(),
  });
  assert.ok(doc, "the isochrone computes");
  assert.equal(doc!.source, "isochrone");
  assert.equal(doc!.complete, true, "every leg resolved — the field is whole");
  assert.equal(doc!.budget_nm, D);
  assert.equal(doc!.speed_kn, SPEED);
  assert.equal(doc!.load_slack_days, REACH_OPS_BUFFER_DAYS);
  assert.equal(doc!.legs.bought, ISOCHRONE_STATIC_EDGES.length + ISOCHRONE_CHOKEPOINTS.length + ISOCHRONE_POL_BASIN_SPOKES, "every graph leg (corridors + chokepoint spokes + basin spokes), each bought ONCE (cached forever after)");
  assert.deepEqual(doc!.legs.failed, []);

  // the swept set, in doctrine order — the budget's own reach (golden-QA loop
  // 7: central_med joins between its east and west neighbors — the Malta
  // channel was the coverage hole; east_med/west_med radii grew to their own
  // basins' spans)
  assert.deepEqual(doc!.basins.map((b) => b.basin),
    ["black_sea", "azov", "marmara", "aegean", "adriatic", "east_med", "central_med", "west_med", "red_sea"]);

  // the loop-7 basin, pinned: cheapest path rides the Bosphorus chain
  // (540+50+250+240+620 = 1,700 + the 162 toll), never the Sicily spoke
  // (1,520+190 = 1,710) — and the circle covers the Malta-channel point the
  // live run missed
  const central = doc!.basins.find((b) => b.basin === "central_med")!;
  assert.deepEqual(central.via, ["bosphorus"]);
  assert.equal(central.dist_nm, 1700);
  assert.equal(central.remaining_budget_nm, D - 1862);
  assert.equal(central.radius_nm, 210, "min(730 × 1.1, extent 210) — extent-capped at the channel's own span");

  // THE acceptance: the Red Sea basin circle, through Suez, with the provenance
  const red = doc!.basins.find((b) => b.basin === "red_sea")!;
  assert.deepEqual(red.via, ["suez"], "the walk went through the Suez node");
  assert.equal(red.dist_nm, 1790, "1,230 (POL→Suez spoke) + 560 (Suez→anchor) sea-nm");
  assert.equal(red.toll_nm, Math.round((SUEZ_TOLL + BOSPHORUS_TOLL) * TOLL_NM_PER_DAY), "Suez 1 d + Bosphorus 0.5 d at 13.5 kn — the X49.1 tolls as distance");
  assert.equal(red.toll_nm, 486);
  assert.equal(red.remaining_budget_nm, D - 1790 - 486, "remaining = D − sea-distance − tolls");
  assert.equal(red.remaining_budget_nm, 316);
  assert.equal(red.radius_nm, Math.round(Math.min(316 * 1.1, red.extent_nm)), "min(remaining × 1.1, basin extent) — the +10% capture buffer survives, per basin");
  assert.equal(red.radius_nm, 348);

  // the home basin is extent-CAPPED, not budget-capped
  const black = doc!.basins.find((b) => b.basin === "black_sea")!;
  assert.equal(black.remaining_budget_nm, D - 260);
  assert.equal(black.radius_nm, 600, "min(2,332 × 1.1, extent 600) — a fat budget paints the sea, never the land");

  // a northbound hull off Jeddah is INSIDE the capture set…
  const circles = doc!.basins.map((b) => ({ lat: b.center.lat, lon: b.center.lon, radius_nm: b.radius_nm, basin: b.basin }));
  assert.ok(inCaptureSet(circles, 21.6, 39.2), "Jeddah captured — the northern Red Sea is swept");
  assert.ok(greatCircleNm([23.0, 37.5], [21.6, 39.2]) <= red.radius_nm, "…inside the Red Sea basin circle specifically");
  // …and nothing beyond the budget is ever swept
  assert.ok(!inCaptureSet(circles, 22.15, 91.72), "Chittagong-class water never enters");
  for (const far of ["arabian_sea", "gulf", "n_europe", "baltic", "w_africa", "bay_of_bengal"]) {
    assert.ok(!doc!.basins.some((b) => b.basin === far), `${far} excluded — the budget is exhausted basins earlier`);
  }
  assert.ok(notes.some((n) => n.includes("bay_of_bengal") && n.includes("budget exhausted")), "the exclusion is NAMED with its arithmetic");
});

/* ── the budget walk's arithmetic, pinned ────────────────────────────── */

test("X49.2: the walk — D, the per-chokepoint toll conversion, remaining-at-node, each toll charged ONCE per path", () => {
  const walk = budgetWalk({ pol: { ...TUAPSE, label: "RUTUA" }, budgetNm: D, speedKn: SPEED, legs: fixtureLegs() });
  const byBasin = new Map(walk.basins.map((b) => [b.basin, b]));

  // the toll conversion: dwell × band_speed × 24 — the X49.1 doctrine constants
  assert.equal(Math.round(SUEZ_TOLL * TOLL_NM_PER_DAY), 324, "Suez convoy 1.0 d → 324 nm at 13.5 kn");
  assert.equal(Math.round(BOSPHORUS_TOLL * TOLL_NM_PER_DAY), 162, "Bosphorus queue 0.5 d → 162 nm");

  // remaining-at-node = D − dist − tolls, per basin
  const azov = byBasin.get("azov")!;
  // cheapest path pol→kerch (150+162) →azov (45): 357 all-in; BOTH edges flag
  // Kerch (the spoke's waypoints, the chain's strait entry) — charged ONCE
  assert.equal(azov.dist_nm, 195);
  assert.equal(azov.toll_nm, Math.round(KERCH_TOLL * TOLL_NM_PER_DAY), "Kerch charged once across two flagging edges — never double");
  assert.equal(azov.remaining_budget_nm, D - 357);
  assert.equal(azov.radius_nm, 160, "extent-capped");
  assert.deepEqual(azov.via, ["kerch"]);

  const marmara = byBasin.get("marmara")!;
  assert.equal(marmara.dist_nm, 590, "540 + 50 through the strait");
  assert.equal(marmara.toll_nm, 162, "Bosphorus once — the pol→bosphorus and bosphorus→marmara edges both flag it");
  assert.equal(marmara.remaining_budget_nm, D - 752);
  assert.deepEqual(marmara.via, ["bosphorus"]);

  const adriatic = byBasin.get("adriatic")!;
  assert.deepEqual(adriatic.via, ["bosphorus", "otranto"], "the via-chokepoint path, in order");
  assert.equal(adriatic.toll_nm, 162, "Otranto is a ZERO-toll topology strait — no convoy-class staging");
  assert.equal(adriatic.dist_nm, 1360);
  assert.equal(adriatic.remaining_budget_nm, D - 1522);

  const west = byBasin.get("west_med")!;
  assert.deepEqual(west.via, ["sicily"], "the cheap path rides the POL→Sicily spoke — Bosphorus's toll was detected on the spoke's waypoints, not the node path");
  assert.equal(west.toll_nm, 162, "the waypoint-detected Bosphorus toll rides the mask even off the node path");

  // the exclusions carry their arithmetic
  const bengal = walk.excluded.find((x) => x.basin === "bay_of_bengal")!;
  assert.match(bengal.reason, /budget exhausted: 5,376 nm all-in vs 2,592 nm/, "6,700-class sea distance never enters a 2,592 nm budget");
});

/* ── the dark vendor → the NAMED radial fallback ─────────────────────── */

test("X49.2: a dark vendor degrades to the legacy radial circle — NAMED, never silent; nothing is persisted", async () => {
  const dark = await computeReachBasins({
    pol: { ...TUAPSE, label: "RUTUA" }, laycan_to: "2026-08-22", vessel_class: null, now: NOW,
    route: async () => null, // every leg unanswered
  });
  assert.equal(dark.doc, null, "no isochrone from a dark vendor");
  assert.ok(dark.notes.some((n) => n.includes("UNAVAILABLE") && n.includes("NAMED radial fallback")), "the fallback names itself");

  const { db, to } = fakeSupabase({ cargo_orders: [{ id: "o1" }], ports: [{ unlocode: "RUTUA", geo: "(39.08,44.1)" }] });
  const ens = await ensureReachBasins(db as never, { id: "o1", laycan_to: "2026-08-22", load_port: "RUTUA", terms: {} }, { route: async () => null, now: NOW });
  assert.equal(ens.source, "radial_fallback");
  assert.equal(ens.basins, null);
  assert.equal(to("cargo_orders").filter((w) => w.op === "update").length, 0, "no reach_basins write on the fallback — the legacy radius stands");
});

test("X49.2: a fresh complete stored set is used as-is — no route calls, no write; a stale input recomputes", async () => {
  const stored: ReachBasinsDoc = {
    version: 1, computed_at: NOW.toISOString(), source: "isochrone", complete: true,
    pol: { ...TUAPSE, label: "RUTUA" }, cancelling: "2026-08-22", budget_nm: D, speed_kn: SPEED, load_slack_days: 2,
    legs: { bought: 30, cache: 0, failed: [] },
    inputs: { laycan_to: "2026-08-22", load_port: "RUTUA", vessel_class: null },
    basins: [{ basin: "black_sea", label: "Black Sea", center: { lat: 43.5, lon: 34.0 }, radius_nm: 600, remaining_budget_nm: 2332, dist_nm: 260, toll_nm: 0, via: [], extent_nm: 600 }],
    notes: [],
  };
  const { db, to } = fakeSupabase({ cargo_orders: [{ id: "o1" }] });
  let calls = 0;
  const fresh = await ensureReachBasins(db as never,
    { id: "o1", laycan_to: "2026-08-22", load_port: "RUTUA", terms: {}, reach_basins: stored },
    { route: (async () => { calls++; return null; }) as IsochroneRouteFn, now: NOW });
  assert.equal(fresh.source, "isochrone");
  assert.equal(fresh.recomputed, false);
  assert.equal(calls, 0, "the stored set rides — the graph is not re-bought");
  assert.equal(to("cargo_orders").filter((w) => w.op === "update").length, 0);

  // a date edit is a new isochrone (the radius's own freshness doctrine)
  const { db: db2 } = fakeSupabase({ cargo_orders: [{ id: "o1" }], ports: [{ unlocode: "RUTUA", geo: "(39.08,44.1)" }] });
  const moved = await ensureReachBasins(db2 as never,
    { id: "o1", laycan_to: "2026-08-25", load_port: "RUTUA", terms: {}, reach_basins: stored },
    { route: fixtureRoute(), now: NOW });
  assert.equal(moved.recomputed, true, "an inputs mismatch recomputes");
  assert.ok(moved.notes.some((n) => n.includes("recomputed")));
});

/* ── the commission rides the basins; the union never double-counts ──── */

test("X49.2: the commissioned sweep tiles the reach_basins set — overlapping basin circles count ONCE in the coverage accounting", async () => {
  // two circles, the second strictly inside the first: every tile of basin_b
  // is basin_a's water — dropped as overlap, never double-bought, never
  // double-counted
  const basinsDoc: ReachBasinsDoc = {
    version: 1, computed_at: NOW.toISOString(), source: "isochrone", complete: true,
    pol: { lat: 44.0, lon: 30.0, label: "RONDJ" }, cancelling: "2026-08-22", budget_nm: D, speed_kn: SPEED, load_slack_days: 2,
    legs: { bought: 30, cache: 0, failed: [] },
    inputs: { laycan_to: "2026-08-22", load_port: "RONDJ", vessel_class: null },
    basins: [
      { basin: "basin_a", label: "A", center: { lat: 44.0, lon: 30.0 }, radius_nm: 200, remaining_budget_nm: 2000, dist_nm: 400, toll_nm: 192, via: ["bosphorus"], extent_nm: 600 },
      { basin: "basin_b", label: "B", center: { lat: 44.0, lon: 30.0 }, radius_nm: 150, remaining_budget_nm: 1000, dist_nm: 1400, toll_nm: 192, via: ["bosphorus"], extent_nm: 600 },
    ],
    notes: [],
  };
  const aTiles = circleTiles({ key: "order:o1:basin_a", lat: 44.0, lon: 30.0, radius_nm: 200 });
  assert.ok(aTiles.length > 2, "the fixture circle actually tiles");
  const { db, to } = fakeSupabase({
    sweep_geometry: [],
    cargo_orders: [{ id: "o1" }],
    ports: [{ unlocode: "RONDJ", geo: "(30.0,44.0)" }],
  });
  const provider = new FixtureProvider([], [{
    imo: 9666555, mmsi: 271000009, name: "MV UNION", typeText: "Bulk Carrier", dwt: 58000,
    lat: aTiles[0].lat, lon: aTiles[0].lon, draughtM: null, destinationText: null, observedAt: "2026-08-13T06:00:00Z",
  } as DiscoveredVessel]);
  let routeCalls = 0;
  const r = await runCommissionedSweep(db as never, provider, {
    id: "o1", tenant_id: "t1", load_port: "RONDJ", laycan_to: "2026-08-22", terms: {}, reach_basins: basinsDoc,
  }, { kind: "register", now: NOW, route: (async () => { routeCalls++; return null; }) as IsochroneRouteFn });

  assert.equal(routeCalls, 0, "the stored complete set is consumed as-is — the graph is not re-bought at commission time");
  assert.ok(r.basins, "the result carries the basin circles");
  assert.equal(r.basins!.length, 2);
  assert.equal(r.basins![0].tiles, aTiles.length, "basin_a tiles its circle");
  assert.equal(r.basins![1].tiles, 0, "basin_b is entirely basin_a's water — every tile dropped as overlap");
  assert.equal(r.tiles_total, aTiles.length, "the overlap never enters the tile accounting");
  assert.ok(r.notes.some((n) => n.includes("overlap") && n.includes("counted once")), "the union accounting is named");
  assert.ok(r.notes.some((n) => n.includes("capture rides 2 basin circle(s)") && n.includes("X49.2")), "the commission says which capture object it tiled");
  assert.equal(r.coverage_pct, 100, "the union sweeps to 100 — had the overlap double-counted, the total would near-double and the coverage would halve");
  const logWrite = to("cargo_orders").find((w) => w.op === "update" && Array.isArray((w.row as { sweep_log?: unknown[] }).sweep_log));
  const entry = (logWrite!.row as { sweep_log: { capture?: string; basin_count?: number }[] }).sweep_log[0];
  assert.equal(entry.capture, "basins", "the ledger says which capture object it tiled");
  assert.equal(entry.basin_count, 2);
});

test("X49.2: no stored set + a dark vendor → the commission tiles the LEGACY radial circle, fallback named", async () => {
  const { db } = fakeSupabase({
    sweep_geometry: [],
    cargo_orders: [{ id: "o1" }],
    ports: [{ unlocode: "RUTUA", geo: "(39.08,44.1)" }],
  });
  const provider = new FixtureProvider([], []);
  const r = await runCommissionedSweep(db as never, provider, {
    id: "o1", tenant_id: "t1", load_port: "RUTUA", laycan_to: "2026-08-22", terms: {},
  }, { kind: "register", now: NOW, route: (async () => null) as IsochroneRouteFn });
  assert.equal(r.basins, null, "no basin set — the radial circle carries the sweep");
  // the legacy radius is the same budget arithmetic ON THE SAME CLOCK — the
  // commission now honors the injected now (the x42-20 time-bomb fix), so the
  // pin computes with it too and stays deterministic forever
  const expected = reachabilityRadiusNm({ laycan_to: "2026-08-22", vessel_class: null, now: NOW });
  assert.ok(!("error" in expected) && Math.abs(r.circle!.radius_nm - expected.radius_nm) <= 1, "the legacy radius is the same budget D — ballast days × class speed");
  assert.ok(r.notes.some((n) => n.includes("UNAVAILABLE") && n.includes("NAMED radial fallback")), "the degradation names itself");
  assert.ok(r.notes.some((n) => n.includes("capture rides the LEGACY radial circle")), "the commission's own note says which object it tiled");
  assert.ok(r.tiles_total > 0, "the radial circle still tiles");
});

/* ── the consumers' shared reads ─────────────────────────────────────── */

test("X49.2: inCaptureSet is the UNION; orderCaptureCircles prefers a complete basin set, else the legacy radius, and refuses a partial field", () => {
  const circles = [
    { lat: 44.0, lon: 30.0, radius_nm: 100, basin: "a" },
    { lat: 46.0, lon: 34.0, radius_nm: 100, basin: "b" },
  ];
  assert.ok(inCaptureSet(circles, 46.5, 34.5), "inside b alone → admitted");
  assert.ok(!inCaptureSet(circles, 45.0, 32.0), "between the two → not captured");

  const partial: ReachBasinsDoc = {
    version: 1, computed_at: NOW.toISOString(), source: "isochrone", complete: false, // budget-cut
    pol: { ...TUAPSE, label: "RUTUA" }, cancelling: "2026-08-22", budget_nm: D, speed_kn: SPEED, load_slack_days: 2,
    legs: { bought: 12, cache: 0, failed: [] },
    inputs: { laycan_to: "2026-08-22", load_port: "RUTUA", vessel_class: null },
    basins: [{ basin: "black_sea", label: "Black Sea", center: { lat: 43.5, lon: 34.0 }, radius_nm: 600, remaining_budget_nm: 2332, dist_nm: 260, toll_nm: 0, via: [], extent_nm: 600 }],
    notes: [],
  };
  assert.equal(readReachBasins(partial), null, "a partial field under-sweeps — consumers refuse it");
  const circlesOf = orderCaptureCircles({ load_lat: TUAPSE.lat, load_lon: TUAPSE.lon, reach_radius_nm: 2592, reach_basins: partial });
  assert.deepEqual(circlesOf, [{ lat: TUAPSE.lat, lon: TUAPSE.lon, radius_nm: 2592, basin: null }], "the legacy radial circle carries a partial field's order");
  const full = { ...partial, complete: true };
  const basins = orderCaptureCircles({ load_lat: TUAPSE.lat, load_lon: TUAPSE.lon, reach_radius_nm: 2592, reach_basins: full });
  assert.deepEqual(basins, [{ lat: 43.5, lon: 34.0, radius_nm: 600, basin: "black_sea" }], "the complete set wins over the radius");
});

/* ── the migration ───────────────────────────────────────────────────── */

test("X49.2 migration: 0118 is idempotent, carries the provenance shape, and the apply-chunk copy is byte-identical", () => {
  const sql = read("../supabase/migrations/0118_reach_basins.sql");
  assert.ok(sql.includes("alter table cargo_orders add column if not exists reach_basins jsonb;"), "the idempotent column add");
  assert.ok(sql.includes("comment on column cargo_orders.reach_basins"), "the provenance-carrying comment");
  for (const field of ["center", "radius_nm", "remaining_budget_nm", "dist_nm", "toll_nm", "via", "complete", "budget_nm"]) {
    assert.ok(sql.includes(field), `the comment pins the ${field} provenance`);
  }
  assert.ok(sql.includes("reach_radius_nm STAYS"), "the legacy fallback is named on the column's own comment");
  assert.ok(sql.includes("notify pgrst, 'reload schema';"), "the PostgREST reload");
  const chunk = read("../supabase/apply-chunks/0118_reach_basins.sql");
  assert.equal(chunk, sql, "the apply-chunks copy is byte-identical");
});

/* ── the wiring pins (the qa-loop3 source-pin doctrine) ──────────────── */

test("X49.2 wiring: the graph reuses the X49.1 toll doctrine; the commission, the lane, the stream and the seat all ride the basins", () => {
  const iso = read("../lib/ais/isochrone.ts");
  const sweep = read("../lib/ais/sweep.ts");
  const lane = read("../lib/engine/matching/lane-run.ts");
  const stream = read("../lib/ais/stream.ts");
  const route = read("../app/api/workers/ais-sweep/route.ts");
  const instruments = read("../lib/copilot/instruments.ts");
  const seaGate = read("../lib/engine/matching/sea-gate.ts");

  // ONE toll doctrine home — the isochrone imports the X49.1 module, never restates it
  assert.ok(iso.includes('from "@/lib/engine/matching/sea-gate"') && iso.includes("CHOKEPOINT_TOLLS"), "the X49.1 tolls are imported, never re-stated");
  assert.ok(seaGate.includes("chokepointCrossings"), "the keyed detection the walk consumes");
  // the budget is the reachability module's own arithmetic
  assert.ok(iso.includes("reachabilityRadiusNm"), "D IS the legacy radius's number — same helper, same clamps");
  // the vendor legs ride the permanent cache on the commission path
  assert.ok(iso.includes("vendorSeaRouteNm"), "the graph's legs are bought once, ever");
  // the transit doctrine comment — nobody re-adds a transit special case at capture
  assert.ok(iso.includes("TRANSITING HULLS NEED NO SPECIAL CASE AT CAPTURE"), "the triangle-inequality note stands");
  assert.match(iso, /triangle[\s\S]{0,20}inequality/, "the proof sketch rides the comment");

  // the commission
  assert.ok(sweep.includes("ensureReachBasins(db, order"), "the commissioned sweep ensures the basin set");
  assert.ok(sweep.includes("capture rides"), "the commission names which capture object it tiled");
  assert.ok(sweep.includes("overlap"), "the union accounting is named");
  // the lane: the capture set drives the boxes and the per-row membership; dest-capture binds into the union
  assert.ok(lane.includes("orderCaptureCircles({"), "the lane reads the capture set");
  assert.ok(lane.includes("captureBoxes = captureCircles.map((c) => circleToBox("), "one SQL box per capture circle");
  assert.ok(lane.includes("for (const { box } of coldCircles)"), "X50.1: the box scan runs over COLD circles only — a warm basin's standing board rides instead");
  assert.ok(lane.includes("inCaptureSet(captureCircles,"), "the per-row union membership test");
  assert.ok(lane.includes("reach_basins"), "the order read carries the set");
  // the stream + the worker route + the seat
  assert.ok(stream.includes("orderCaptureCircles") && stream.includes("reach_basins"), "the rolling feed watches the basin circles");
  assert.ok(route.includes("reach_basins"), "the ais-sweep worker's order read carries the set");
  assert.ok(instruments.includes("readReachBasins"), "the seat's readout surfaces the basin set");
});
