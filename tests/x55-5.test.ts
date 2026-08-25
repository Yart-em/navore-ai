/**
 * X55.5 — basins are the control flow (X49.2 wins; the radius is demoted to
 * the named fallback). The lane HARD-REQUIRED reach_radius_nm as its entry
 * precondition (lane-run.ts's "the circle IS the control flow" — the X42.34
 * keystone text that lost and was struck in the X55.0 pass), which kept
 * 482/495 live orders out of the lane (13 carried a radius, 6 basins). This
 * build:
 *
 *   1. ENTRY PRECONDITION → ENSURE-GEOMETRY-ON-ENTRY (lane-run.ts): an order
 *      with neither reach_basins nor reach_radius_nm computes its geometry
 *      at entry — ensureReachBasins first (the vendor-cached chokepoint
 *      graph), ensureReachRadius as the NAMED radial fallback when the
 *      vendor is dark. Never a refusal for missing geometry; the only
 *      refusal left is no load port at all (a POL is never guessed). The
 *      laycan side rides X49.3 unchanged: a spot/prompt stem's cancelling is
 *      synthesized (pulled to entry so the budget can stand), and when
 *      nothing synthesizes the lane still enters and the sea gate reports
 *      gates_inert — verified intact, not rebuilt.
 *   2. THE COMMISSIONED BACKFILL (lib/ais/reach-backfill.ts +
 *      app/api/workers/reach-backfill): the one-off, secret-gated,
 *      dry-run-DEFAULT, batched, idempotent, self-chaining worker (the
 *      tonnage-identity precedent) that computes reach_basins for every
 *      active/heard order lacking them. Named counts: computed,
 *      fallback_radial, no_load_port (refused loudly, listed).
 *   3. The Americas basin gap (X52.9.4) is verified CLOSED — the anchors
 *      already ride ISOCHRONE_BASINS/ISOCHRONE_CHOKEPOINTS; pinned here so
 *      the report can say so.
 *
 * The fixture graph below is the x49-2 pin table (the same physical
 * chokepoint graph, Tuapse POL): every leg the walk can ask for, strict —
 * an unlisted leg is a test bug, not a corridor estimate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ISOCHRONE_BASINS, ISOCHRONE_CHOKEPOINTS,
  type IsochroneRouteFn, type ReachBasinsDoc,
} from "../lib/ais/isochrone";
import { ensureEntryGeometry } from "../lib/engine/matching/lane-run";
import { synthesizeCancelling, __resetLaycanDoctrineCache } from "../lib/engine/matching/laycan-inference";
import {
  runReachBackfill, reachBackfillChainBody, REACH_BACKFILL_MAX_CHAIN_DEPTH,
} from "../lib/ais/reach-backfill";
import { fakeSupabase } from "./fake-supabase";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const NOW = new Date("2026-08-13T00:00:00.000Z");
const TUAPSE = { lat: 44.1, lon: 39.08 };
const CANCELLING = "2026-08-22"; // date-only → end-of-day; 10 d out, 8 ballast days

/* ── the fixture graph (the x49-2 pin table) ───────────────────────────── */

const NODE = new Map<string, string>();
for (const c of ISOCHRONE_CHOKEPOINTS) NODE.set(`${c.lat},${c.lon}`, c.key);
for (const b of ISOCHRONE_BASINS) NODE.set(`${b.lat},${b.lon}`, b.key);
NODE.set(`${TUAPSE.lat},${TUAPSE.lon}`, "pol");

const BOSPORUS_WP: [number, number] = [29.10, 41.10];
const SUEZ_WP: [number, number] = [32.35, 30.60];
const KERCH_WP: [number, number] = [36.70, 45.40];

const LEG_NM: Record<string, { nm: number; wp?: [number, number][] }> = {
  "pol|bosphorus": { nm: 540, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP] },
  "pol|kerch": { nm: 150, wp: [[TUAPSE.lon, TUAPSE.lat], KERCH_WP] },
  "pol|suez": { nm: 1230, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, SUEZ_WP] },
  "pol|gibraltar": { nm: 1980, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, [-5.60, 35.95]] },
  "pol|otranto": { nm: 1240, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, [19.00, 40.20]] },
  "pol|sicily": { nm: 1520, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, [11.00, 37.30]] },
  "pol|hormuz": { nm: 3300, wp: [[TUAPSE.lon, TUAPSE.lat], BOSPORUS_WP, SUEZ_WP, [56.30, 26.55]] },
  "pol|black_sea": { nm: 260, wp: [[TUAPSE.lon, TUAPSE.lat], [34.00, 43.50]] },
  "pol|azov": { nm: 200, wp: [[TUAPSE.lon, TUAPSE.lat], KERCH_WP, [37.00, 46.00]] },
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
  // legs) — the strict table covers every leg the walk can ask for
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
  assert.ok(k, `fixture graph: no node at ${p.lat},${p.lon}`);
  return k;
}

function fixtureRoute(calls?: string[]): IsochroneRouteFn {
  return async (from, to) => {
    const a = nodeOf(from), b = nodeOf(to);
    calls?.push(`${a}|${b}`);
    const leg = LEG_NM[`${a}|${b}`] ?? LEG_NM[`${b}|${a}`];
    assert.ok(leg, `fixture graph: no leg ${a}|${b}`);
    return { nm: leg.nm, waypoints: leg.wp ?? null, source: "cache" as const };
  };
}

const DARK: IsochroneRouteFn = async () => null; // every leg unanswered — the vendor is dark

const RUTUA_PORT = { unlocode: "RUTUA", geo: "(39.08,44.1)" }; // (lon,lat) — the ports.geo convention

function storedDoc(over: Partial<ReachBasinsDoc> = {}): ReachBasinsDoc {
  return {
    version: 1, computed_at: NOW.toISOString(), source: "isochrone", complete: true,
    pol: { ...TUAPSE, label: "RUTUA" }, cancelling: CANCELLING, budget_nm: 2592, speed_kn: 13.5, load_slack_days: 2,
    legs: { bought: 34, cache: 0, failed: [] },
    inputs: { laycan_to: CANCELLING, load_port: "RUTUA", vessel_class: null },
    basins: [{ basin: "black_sea", label: "Black Sea", center: { lat: 43.5, lon: 34.0 }, radius_nm: 600, remaining_budget_nm: 2332, dist_nm: 260, toll_nm: 0, via: [], extent_nm: 600 }],
    notes: [],
    ...over,
  };
}

/* ── 1. the entry ensure ───────────────────────────────────────────────── */

test("X55.5 entry: an order with NO geometry gets the basin set computed ON ENTRY — persisted, named", async () => {
  const { db, to } = fakeSupabase({ cargo_orders: [{ id: "o1" }], ports: [RUTUA_PORT] });
  const calls: string[] = [];
  const geo = await ensureEntryGeometry(db as never,
    { id: "o1", load_port: "RUTUA", terms: {} },
    { cancelling: CANCELLING, route: fixtureRoute(calls), now: NOW });

  assert.equal(geo.source, "isochrone");
  assert.equal(geo.recomputed, true, "nothing stored → the compute fires at entry");
  assert.ok(calls.length > 0, "the chokepoint graph was walked (through the route seam)");
  const doc = geo.reach_basins as ReachBasinsDoc;
  assert.equal(doc.source, "isochrone");
  assert.equal(doc.complete, true, "the full fixture graph completes");
  assert.equal(doc.inputs.laycan_to, CANCELLING, "the inputs key is the cancelling the entry used");
  assert.ok(doc.basins.some((b) => b.basin === "black_sea"), "the home basin is in the set");
  assert.ok(doc.basins.some((b) => b.basin === "red_sea"), "the X49.2 acceptance survives at entry: Tuapse reaches THROUGH Suez");
  assert.ok(geo.notes.some((n) => n.includes("reach isochrone (X49.2)")), "the note NAMES which geometry stood");

  const writes = to("cargo_orders").filter((w) => w.op === "update");
  assert.equal(writes.length, 1, "the computed set is persisted to the order row");
  assert.equal(((writes[0].row as { reach_basins: ReachBasinsDoc }).reach_basins).source, "isochrone");
});

test("X55.5 entry: a vendor-dark entry stands the NAMED radial fallback", async () => {
  const { db, to } = fakeSupabase({ cargo_orders: [{ id: "o1" }], ports: [RUTUA_PORT] });
  const geo = await ensureEntryGeometry(db as never,
    { id: "o1", load_port: "RUTUA", terms: {} },
    { cancelling: CANCELLING, route: DARK, now: NOW });

  assert.equal(geo.source, "radial_fallback", "the vendor answered NO graph leg");
  assert.equal(geo.reach_radius_nm, 2592, "8 ballast days × 13.5 kn × 24 — the reachability module's own arithmetic");
  assert.ok(geo.notes.some((n) => n.includes("NAMED radial fallback")), "the fallback is NAMED in the run's notes, never silent");

  const writes = to("cargo_orders").filter((w) => w.op === "update");
  assert.equal(writes.length, 1, "the radius is stamped beside (X49.2: written right beside the basin path)");
  const row = writes[0].row as { reach_radius_nm: number; reach_inputs: Record<string, unknown> };
  assert.equal(row.reach_radius_nm, 2592);
  assert.deepEqual(row.reach_inputs, { laycan_to: CANCELLING, load_port: "RUTUA", vessel_class: null },
    "the freshness key lands with the circle — a later entry with the same inputs never recomputes");
});

test("X55.5 entry: an order WITH a fresh complete basin set is NEVER recomputed — zero route calls, zero writes", async () => {
  const { db, to } = fakeSupabase({ cargo_orders: [{ id: "o1" }] });
  let calls = 0;
  const geo = await ensureEntryGeometry(db as never,
    { id: "o1", load_port: "RUTUA", terms: {}, reach_basins: storedDoc() },
    { cancelling: CANCELLING, route: (async () => { calls++; return null; }) as IsochroneRouteFn, now: NOW });

  assert.equal(geo.source, "isochrone");
  assert.equal(geo.recomputed, false, "freshness/inputs-keyed: the stored set rides (the ensure functions' own rule)");
  assert.equal(calls, 0, "the graph is not re-bought");
  assert.equal(to("cargo_orders").filter((w) => w.op === "update").length, 0, "nothing is rewritten");
});

test("X55.5 entry: a spot order's cancelling is SYNTHESIZED for the budget; nothing synthesizable → unavailable, named, and the lane still enters", async () => {
  __resetLaycanDoctrineCache();
  const { db } = fakeSupabase({
    cargo_orders: [{ id: "o1" }],
    ports: [RUTUA_PORT],
    laycan_doctrine: [{ term: "spot", mode: "offset_days", days_from: 0, days_to: 10 }],
  });
  // the entry step (lane-run) synthesizes the cancelling for a spot/prompt
  // stem BEFORE the geometry ensure — the same X49.3 doctrine the gate-time
  // synthesis uses
  const synth = await synthesizeCancelling(db as never, { text: "spot stem, bss vessel's dates", basin: "black_sea", size_class: "supramax", now: NOW });
  assert.ok(synth, "the spot term synthesizes");
  assert.equal(synth!.to, "2026-08-23", "today + the doctrine's spot days_to");

  const geo = await ensureEntryGeometry(db as never,
    { id: "o1", load_port: "RUTUA", terms: {} },
    { cancelling: synth!.to, route: fixtureRoute(), now: NOW });
  assert.equal(geo.source, "isochrone", "a laycan-less spot order enters with geometry — computed against the synthesized window");
  assert.equal((geo.reach_basins as ReachBasinsDoc).cancelling, "2026-08-23");

  // …and when NOTHING synthesizes either, no geometry can stand — but that
  // is gates_inert territory (X49.3), never an entry refusal
  __resetLaycanDoctrineCache();
  const { db: db2, to } = fakeSupabase({ cargo_orders: [{ id: "o2" }], ports: [RUTUA_PORT], laycan_doctrine: [] });
  const none = await synthesizeCancelling(db2 as never, { text: "laycan first half Oct subject stem", now: NOW });
  assert.equal(none, null, "no spot/prompt term — nothing to synthesize");
  const geo2 = await ensureEntryGeometry(db2 as never,
    { id: "o2", load_port: "RUTUA", terms: {} },
    { cancelling: null, route: fixtureRoute(), now: NOW });
  assert.equal(geo2.source, "unavailable");
  assert.ok(geo2.notes.some((n) => n.includes("no laycan_to")), "named — no budget without a cancelling");
  assert.equal(to("cargo_orders").filter((w) => w.op === "update").length, 0, "nothing is invented");
});

/* ── 2. the lane wiring (source pins — the pieces above are behavior-tested) ── */

test("X55.5 wiring: lane entry is ensure-on-entry — the X42.34 radius keystone is GONE, the ensure sits before the capture read", () => {
  const lane = read("../lib/engine/matching/lane-run.ts");

  // the loser text is dead
  assert.ok(!lane.includes("the circle IS the control flow"), "the X42.34 keystone text is struck from the lane");
  assert.ok(!lane.includes("no reachability circle (load_lat/load_lon/reach_radius_nm)"), "the radius hard-requirement is gone");
  assert.ok(!lane.includes("run the ais-sweep order mode first"), "no more 'come back with a circle' refusal");

  // the ensure is wired at entry, BEFORE the capture set is read
  assert.ok(lane.includes("await ensureEntryGeometry(db"), "the entry ensure is called");
  assert.ok(
    lane.indexOf("await ensureEntryGeometry(db") < lane.indexOf("const captureCircles = orderCaptureCircles({"),
    "geometry is ensured before capture reads it",
  );
  assert.ok(lane.includes("ensureReachBasins(db") && lane.includes("ensureReachRadius(db"),
    "basins first, the radial circle the named fallback (both ride the ensure functions' freshness key)");
  assert.ok(lane.includes("reach_radius_nm, reach_inputs, reach_basins, sweep_log"),
    "the entry read carries the radius's freshness key (it was selected nowhere before — every commission recomputed blind)");

  // the ONLY refusal left is no load port at all — a missing ORDER FACT, not geometry
  assert.ok(lane.includes("nothing to hang a circle on"), "the no-load-port refusal is the one refusal left");
  assert.ok(lane.includes("the lane NEVER refuses for missing GEOMETRY"), "and it says so");

  // a cancelling-less order still enters: capture is EMPTY and named, never invented
  assert.ok(lane.includes("capture is EMPTY this run"), "the empty-capture run names itself");
  assert.ok(lane.includes("?? entryCancelling"), "the entry-synthesized cancelling threads into the commissioned sweep");
});

test("X55.5 wiring: the X49.3 laycan semantics are INTACT — synthesis at entry AND at the gates; gates_inert when nothing synthesizes", () => {
  const lane = read("../lib/engine/matching/lane-run.ts");
  const x40 = read("../lib/engine/matching/x40-lane.ts");

  assert.ok(lane.includes("entry geometry reads the SYNTHESIZED cancelling"), "a spot stem's window is synthesized AT ENTRY (so the budget can stand)");
  assert.ok(
    lane.indexOf("entry geometry reads the SYNTHESIZED cancelling") < lane.indexOf("await runTonnageLane(order"),
    "the entry synthesis lands before the lane's gates run",
  );
  assert.ok(lane.includes("synthesizeCancelling(db"), "the lane-time synthesis still stamps the order for the sea gate");

  // X49.3's own semantics, verified not rebuilt: neither stated nor
  // synthesizable → the gate counts itself INERT on the run stats and the
  // far sentinel drops nobody — the lane enters regardless
  assert.ok(x40.includes("gates_inert"), "the inert count rides the run stats");
  assert.ok(x40.includes("the inert sentinel"), "the inert sentinel stands — nothing can fail it, and it is the count, not a pass");
});

test("X55.5 wiring: the loop's lane entry rides the SAME door (the loop itself is another session's lane — read-only here)", () => {
  const registry = read("../lib/copilot/registry.ts");
  assert.ok(registry.includes("/api/workers/tonnage-lane"),
    "the loop/copilot lane capability dispatches to the tonnage-lane worker → runLaneForOrder → the entry ensure; there is no second gate to fix");
  const loopInstruments = read("../lib/copilot/instruments.ts");
  assert.ok(loopInstruments.includes("readReachBasins"), "the seat's reachability readout REPORTS gaps — it was never an entry precondition");
});

/* ── 3. the commissioned backfill ──────────────────────────────────────── */

test("X55.5 worker: DRY RUN writes nothing; APPLY computes and stamps; the honest re-run computes ZERO", async () => {
  const cohort = [{
    id: "o1", tenant_id: "t1", status: "active", load_port: "RUTUA",
    load_lat: null, load_lon: null, laycan_from: null, laycan_to: CANCELLING,
    terms: {}, reach_basins: null, reach_radius_nm: null, reach_inputs: null,
  }];
  const route = fixtureRoute();

  // DRY RUN — the compute fires for real (so the report names what an apply
  // stamps); NOTHING lands on cargo_orders
  const dryDb = fakeSupabase({ cargo_orders: cohort, ports: [RUTUA_PORT] });
  const dry = await runReachBackfill({ dryRun: true, batchSize: 20, route, now: NOW }, dryDb.db);
  assert.equal(dry.dry_run, true);
  assert.equal(dry.computed, 1, "the dry run names what an apply WOULD stamp");
  assert.equal(dryDb.to("cargo_orders").length, 0, "dry run: nothing written to the orders");
  assert.equal(dry.queue_empty, true);

  // APPLY — computed and persisted
  const applyDb = fakeSupabase({ cargo_orders: cohort, ports: [RUTUA_PORT] });
  const apply = await runReachBackfill({ dryRun: false, batchSize: 20, route, now: NOW }, applyDb.db);
  assert.equal(apply.computed, 1);
  assert.equal(apply.moved, 1);
  const writes = applyDb.to("cargo_orders").filter((w) => w.op === "update");
  assert.equal(writes.length, 1);
  const stamped = (writes[0].row as { reach_basins: ReachBasinsDoc }).reach_basins;
  assert.equal(stamped.complete, true);
  assert.equal(stamped.inputs.laycan_to, CANCELLING);

  // IDEMPOTENT — the re-run's cohort sees the stamped set, inputs-current,
  // and computes ZERO (the ensure functions' own freshness key)
  const rerunDb = fakeSupabase({ cargo_orders: [{ ...cohort[0], reach_basins: stamped }], ports: [RUTUA_PORT] });
  const rerun = await runReachBackfill({ dryRun: false, batchSize: 20, route, now: NOW }, rerunDb.db);
  assert.equal(rerun.computed, 0, "the honest re-run computes zero");
  assert.equal(rerun.fresh, 1, "the stamped order is fresh-skipped, never recomputed");
  assert.equal(rerun.moved, 0);
  assert.equal(rerunDb.to("cargo_orders").length, 0, "and rewrites nothing");
});

test("X55.5 worker: no-load-port orders are REFUSED loudly and listed; the batch cap defers and the chain body carries the hop", async () => {
  __resetLaycanDoctrineCache();
  const row = (id: string, over: Record<string, unknown> = {}) => ({
    id, tenant_id: "t1", status: "active", load_port: "RUTUA",
    load_lat: null, load_lon: null, laycan_from: null, laycan_to: CANCELLING,
    terms: {}, reach_basins: null, reach_radius_nm: null, reach_inputs: null, ...over,
  });
  const cohort = [
    row("o1"), row("o2"),
    row("o3", { status: "heard", load_port: null, terms: { load_text: "Constanza-ish free text" } }),
    row("o4", { load_port: "XXXXX" }), // a code neither the artifact nor the gazetteer places
    row("o5", { laycan_to: null }),    // no cancelling, and an empty doctrine synthesizes none
    row("o6", { laycan_to: null, terms: { raw: "45k grains spot stem" } }), // synthesized via the doctrine
  ];
  const { db } = fakeSupabase({
    cargo_orders: cohort,
    ports: [RUTUA_PORT],
    laycan_doctrine: [{ term: "spot", mode: "offset_days", days_from: 0, days_to: 10 }],
  });
  const stats = await runReachBackfill({ dryRun: false, batchSize: 2, route: fixtureRoute(), now: NOW }, db as never);

  assert.equal(stats.scanned, 6, "the whole cohort is examined every hop");
  assert.equal(stats.computed, 2, "the batch cap bounds the compute");
  assert.equal(stats.remaining, 1, "the third compute-eligible order defers to the next hop");
  assert.equal(stats.queue_empty, false);
  assert.equal(stats.cancelling_synthesized, 1, "the spot stem's window came from the doctrine (X49.3)");

  const refusedIds = stats.no_load_port.map((r) => r.order_id).sort();
  assert.deepEqual(refusedIds, ["o3", "o4"], "both no-load-port orders are listed, per order");
  assert.match(stats.no_load_port[0].reason, /never a guessed|never resolved/i, "the refusal is loud and says why");
  assert.deepEqual(stats.no_cancelling.map((r) => r.order_id), ["o5"], "the unsynthesizable order is listed too — the lane still enters it (gates_inert)");
  assert.ok(stats.notes.some((n) => n.includes("REFUSED")), "the run-level note names the refusal count");

  // the chain: work remains AND this hop moved work → the next hop's body
  const next = reachBackfillChainBody(stats, { tenantId: "t1", batchSize: 2 }, 0);
  assert.deepEqual(next, { dry_run: false, tenant_id: "t1", batch_size: 2, chain_depth: 1 });
  // …and the honesty pair: a dry run, an empty queue, a stall and the depth
  // wall each fire NOTHING
  assert.equal(reachBackfillChainBody({ ...stats, dry_run: true }, {}, 0), null, "a DRY RUN never chains — one report");
  assert.equal(reachBackfillChainBody({ ...stats, queue_empty: true }, {}, 0), null);
  assert.equal(reachBackfillChainBody({ ...stats, moved: 0 }, {}, 0), null, "a run that moves nothing fires nothing");
  assert.equal(reachBackfillChainBody(stats, {}, REACH_BACKFILL_MAX_CHAIN_DEPTH), null, "the depth wall stands");
});

test("X55.5 worker: a dark vendor stamps the NAMED radial fallback instead of the basin set", async () => {
  const cohort = [{
    id: "o1", tenant_id: "t1", status: "active", load_port: "RUTUA",
    load_lat: null, load_lon: null, laycan_from: null, laycan_to: CANCELLING,
    terms: {}, reach_basins: null, reach_radius_nm: null, reach_inputs: null,
  }];
  const { db, to } = fakeSupabase({ cargo_orders: cohort, ports: [RUTUA_PORT] });
  const stats = await runReachBackfill({ dryRun: false, batchSize: 20, route: DARK, now: NOW }, db as never);

  assert.equal(stats.computed, 0, "no isochrone from a dark vendor");
  assert.equal(stats.fallback_radial, 1, "the legacy radial circle stands — NAMED");
  assert.ok(stats.notes.some((n) => n.includes("NAMED fallback")), "the report names the fallback per order");
  const writes = to("cargo_orders").filter((w) => w.op === "update");
  assert.equal(writes.length, 1);
  assert.equal((writes[0].row as { reach_radius_nm: number }).reach_radius_nm, 2592);
  assert.equal(reachBackfillChainBody(stats, {}, 0), null, "queue is empty after the stamp — nothing chains");
});

test("X55.5 route: secret-gated, dry-run by default, heartbeat under its own name, NO cron shape — the tonnage-identity precedent", () => {
  const routeSrc = read("../app/api/workers/reach-backfill/route.ts");
  assert.match(routeSrc, /x-ingest-secret/, "the ingest-secret gate");
  assert.match(routeSrc, /dry_run: z\.boolean\(\)\.optional\(\)/);
  assert.match(routeSrc, /dry_run \?\? true/, "DEFAULT DRY RUN — an apply is an explicit choice");
  assert.match(routeSrc, /withHeartbeat\("reach-backfill"/, "the heartbeat lands under the worker's own name");
  assert.match(routeSrc, /dryRun \? null : reachBackfillChainBody/, "a DRY RUN never chains");
  assert.doesNotMatch(routeSrc, /export\s+async\s+function\s+GET/, "no cron-shaped GET — nothing for vercel.json to call");

  // the tripwires, pinned: a one-off commissioned worker is in NEITHER the
  // cron list NOR the WORKERS registry NOR the unscheduled declaration (a
  // POST-only secret-gated route is not cron-shaped — ops-pipeline walks for
  // those); ops-incidents binds that registry to vercel.json EXACTLY
  const crons = (JSON.parse(read("../vercel.json")) as { crons: { path: string }[] }).crons;
  assert.ok(!crons.some((c) => c.path.includes("reach-backfill")), "one-off, no cron — fired by ops");
  const anomaliesSrc = read("../app/api/ops/anomalies/route.ts");
  const registered = [...anomaliesSrc.matchAll(/\{\s*worker:\s*"([^"]+)",\s*cron:/g)].map((m) => m[1]);
  assert.ok(!registered.includes("reach-backfill"), "not in WORKERS — the registry IS vercel.json's cron list");
  const pipelineSrc = read("../app/api/ops/pipeline/route.ts");
  const unscheduled = /const UNSCHEDULED_WORKERS[\s\S]*?\n\];/.exec(pipelineSrc)?.[0] ?? "";
  assert.ok(!unscheduled.includes("reach-backfill"), "not cron-shaped, so not declared-unscheduled either — the tonnage-identity shape exactly");
});

/* ── 4. the Americas gap (X52.9.4) rides this item — verified CLOSED ───── */

test("X55.5/X52.9.4: the Americas basin anchors exist — the gap the sibling build closed stays closed", () => {
  const basins = new Set(ISOCHRONE_BASINS.map((b) => b.key));
  for (const k of ["us_gulf", "us_east", "n_brazil", "w_s_america"]) {
    assert.ok(basins.has(k), `ISOCHRONE_BASINS carries ${k} — no rebuild owed (X52.9.4 shipped it)`);
  }
  const gates = new Set(ISOCHRONE_CHOKEPOINTS.map((c) => c.key));
  for (const k of ["florida", "yucatan", "panama"]) {
    assert.ok(gates.has(k), `the Americas gate ${k} rides the chokepoint graph`);
  }
});
