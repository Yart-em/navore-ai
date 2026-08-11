/**
 * X14.1c — the sweep_basin instrument. The planner could census an ORDER's
 * circle (commission_sweep) but could not name a BASIN. Pins:
 *   1. a basin name resolves to its doctrine circles (key exact, else label/key
 *      ilike), enabled rows only;
 *   2. monitoring and census expansions DIFFER — one point per circle per call
 *      versus the complete hex cover, with the per-circle point estimate (the
 *      catalog's cost math) carried on the result;
 *   3. a bogus basin is a NAMED refusal — zero vendor calls, zero stamps,
 *      never a silent empty sweep;
 *   4. swept doctrine rows get the fresh stamp (the order-commissioned path's
 *      uncoveredTiles never re-buys it);
 *   5. the instrument dispatches {basin, mode} to the commissioned-sweep
 *      worker, cost math in the catalog description (instrument granularity
 *      is plan granularity).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeSupabase } from "./fake-supabase";
import { basinCircles, runBasinSweep } from "../lib/ais/sweep";
import { FixtureProvider } from "../lib/ais/provider";
import type { DiscoveredVessel } from "../lib/ais/provider";
import { getCapability } from "../lib/copilot/registry";
import { INSTRUMENT_PRICES } from "../lib/copilot/instruments";

const NOW = new Date("2026-08-10T12:00:00.000Z");

/* open-water circles (central Black Sea) so the land-drop keeps every tile —
 * the expansion counts are the point, not the geography */
const GEOMETRY: Record<string, unknown>[] = [
  { kind: "port_circle", key: "danube_river", label: "Danube River", lat: 43.5, lon: 34.0, radius_nm: 60, priority: 1, last_swept_at: null, enabled: true },
  { kind: "anchorage", key: "danube_anchorage", label: "Danube Anchorage", lat: 42.5, lon: 33.0, radius_nm: 60, priority: 2, last_swept_at: null, enabled: true },
  { kind: "chokepoint", key: "suez_canal", label: "Suez Canal", lat: 30.5, lon: 32.3, radius_nm: 40, priority: 3, last_swept_at: null, enabled: true },
  { kind: "port_circle", key: "danube_old", label: "Danube Old (disabled)", lat: 44.0, lon: 35.0, radius_nm: 30, priority: 9, last_swept_at: null, enabled: false },
];

const VESSELS: DiscoveredVessel[] = [
  { imo: 9600001, mmsi: 211000001, name: "BASIN ONE", typeText: "Bulk Carrier", dwt: null, lat: 43.5, lon: 34.0, draughtM: null, destinationText: null, observedAt: "2026-08-10T10:00:00.000Z" },
  { imo: 9600002, mmsi: 211000002, name: "BASIN TWO", typeText: "General Cargo", dwt: null, lat: 43.6, lon: 34.1, draughtM: null, destinationText: null, observedAt: "2026-08-10T10:00:00.000Z" },
];

const fakeDb = () => fakeSupabase({
  sweep_geometry: GEOMETRY,
  vessels: [], vessel_positions: [], vessel_mmsi_stubs: [], basin_fleets: [],
});

/* ── 1 · the basin name resolves to its circles ──────────────────────── */

test("X14.1c: a basin name resolves to its sweep_geometry circles — key exact, else label ilike, enabled only", async () => {
  const { db } = fakeDb();
  const byKey = await basinCircles(db, "danube_river");
  assert.equal(byKey.matched, "key");
  assert.deepEqual(byKey.rows.map((r) => r.key), ["danube_river"]);

  const byLabel = await basinCircles(db, "DANUBE");
  assert.equal(byLabel.matched, "label", "case-insensitive label/key contains");
  assert.deepEqual(byLabel.rows.map((r) => r.key), ["danube_river", "danube_anchorage"], "both Danube circles, priority order");
  assert.ok(!byLabel.rows.some((r) => r.key === "danube_old"), "a disabled row never resolves");
  assert.ok(byLabel.known.some((k) => k.includes("suez_canal")), "the known list names what exists for the refusal text");
});

/* ── 2 · monitoring and census expansions differ ─────────────────────── */

test("X14.1c: monitoring sweeps ONE point per circle; census hex-covers every tile — the point estimates differ", async () => {
  const mon = fakeDb();
  const monResult = await runBasinSweep(mon.db, new FixtureProvider([], VESSELS), "danube", "monitoring", { now: NOW });
  assert.equal(monResult.resolved, true);
  assert.equal(monResult.circles.length, 2);
  for (const c of monResult.circles) {
    assert.ok(c.points_total > 1, `the full hex cover of ${c.key} is several points (got ${c.points_total})`);
    assert.equal(c.points_this_call, 1, "monitoring buys the cheap rotation — one point per circle per call");
  }
  assert.equal(monResult.swept.length, 2, "two circles, two points swept");

  const cen = fakeDb();
  const cenResult = await runBasinSweep(cen.db, new FixtureProvider([], VESSELS), "danube", "census", { now: NOW });
  assert.equal(cenResult.circles.length, 2);
  const censusTotal = cenResult.circles.reduce((s, c) => s + c.points_this_call, 0);
  assert.ok(censusTotal > 2, `census buys the complete cover (got ${censusTotal} points across 2 circles)`);
  for (const c of cenResult.circles) assert.equal(c.points_this_call, c.points_total, "census = every tile of the circle");
  assert.ok(cenResult.discovered > 0, "the fixture hulls inside the circle were discovered");
  assert.ok(cenResult.swept.length > monResult.swept.length, "the expansions genuinely differ");
});

/* ── 3 · a bogus basin is a named refusal ────────────────────────────── */

test("X14.1c: a bogus basin is a NAMED refusal — zero vendor calls, zero stamps, never a silent empty sweep", async () => {
  let vendorCalls = 0;
  const counting = new FixtureProvider([], VESSELS);
  const orig = counting.areaSweep.bind(counting);
  counting.areaSweep = async (a) => { vendorCalls++; return orig(a); };
  const { db, writes } = fakeDb();
  const r = await runBasinSweep(db, counting, "atlantis", "census", { now: NOW });
  assert.equal(r.resolved, false);
  assert.ok(r.refusal, "the refusal is named");
  assert.ok(r.refusal!.includes('"atlantis"'), "it names the bogus basin");
  assert.ok(r.refusal!.includes("danube_river"), "and it names what DOES exist");
  assert.equal(vendorCalls, 0, "NOTHING was bought");
  assert.equal(r.swept.length, 0);
  assert.equal(writes.filter((w) => w.table === "sweep_geometry").length, 0, "no fresh stamp on a refusal");
});

/* ── 4 · swept doctrine rows get the fresh stamp ─────────────────────── */

test("X14.1c: a swept circle's doctrine row is stamped fresh (last_swept_at)", async () => {
  const { db, writes } = fakeDb();
  const r = await runBasinSweep(db, new FixtureProvider([], VESSELS), "danube", "monitoring", { now: NOW });
  assert.ok(r.swept.length > 0);
  const stamps = writes.filter((w) => w.table === "sweep_geometry" && w.op === "update");
  assert.ok(stamps.length > 0, "the fresh stamp landed");
  assert.equal((stamps[0].row as Record<string, unknown>).last_swept_at, NOW.toISOString());
});

/* ── 5 · the instrument: catalog cost math, dispatch shape, refusal path ── */

test("X14.1c: sweep_basin is registered with the per-circle cost math in the catalog", () => {
  const cap = getCapability("sweep_basin");
  assert.ok(cap, "the instrument is registered (plan granularity)");
  assert.equal(cap!.class, "engine");
  assert.ok(cap!.description.includes("capped 500/call"), "the cost math pattern rides the catalog description");
  assert.ok(cap!.description.includes("points"), "the per-circle point estimate is quotable");
  assert.ok(INSTRUMENT_PRICES.sweep_basin?.includes("500/call"), "the priced catalog carries the same math");
  const good = cap!.input.safeParse({ basin: "danube" });
  assert.equal(good.success, true);
  assert.equal((good as { data: { mode: string } }).data.mode, "monitoring", "the cheap rotation is the default");
  assert.equal(cap!.input.safeParse({ basin: "" }).success, false, "an empty basin is refused by the schema");
});

test("X14.1c: the handler refuses a bogus basin WITHOUT dispatching; a real one dispatches {basin, mode}", async () => {
  const cap = getCapability("sweep_basin")!;
  const { db } = fakeDb();
  const ctx = { db, tenantId: "t1", deskId: null, now: NOW, threadIsPrivate: false } as never;

  process.env.INGEST_WEBHOOK_SECRET = "test-secret";
  process.env.APP_ORIGIN = "https://test.invalid";
  const calls: { url: string; body: unknown }[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    const bogus = await cap.handler({ basin: "atlantis", mode: "census" }, ctx);
    assert.equal((bogus.payload as Record<string, unknown>).resolved, false);
    assert.equal(calls.length, 0, "a bogus basin NEVER commissions a sweep");
    assert.ok(bogus.gaps.some((g) => g.includes("atlantis")), "the refusal is named in the gaps");
    assert.ok(bogus.summary.includes("NO basin"), "and in the summary");

    const good = await cap.handler({ basin: "danube", mode: "census" }, ctx);
    assert.equal(calls.length, 1, "the resolved basin dispatches exactly once");
    assert.ok(calls[0].url.endsWith("/api/workers/ais-sweep"), "through the commissioned-sweep worker");
    assert.deepEqual(calls[0].body, { basin: "danube", mode: "census" }, "the dispatch carries basin + mode");
    const payload = good.payload as Record<string, unknown>;
    assert.equal(payload.resolved, true);
    assert.equal(payload.dispatched, true);
    const circles = payload.circles as { key: string; points: number }[];
    assert.equal(circles.length, 2, "the per-circle estimates ride the payload");
    assert.ok(circles.every((c) => c.points > 1), "each circle's census cost is its tile count");
    assert.ok((payload.points_estimate as number) > 2, "census estimates the full cover, not the rotation");
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.INGEST_WEBHOOK_SECRET;
    delete process.env.APP_ORIGIN;
  }
});

test("X14.1c: the worker route accepts the basin body and runs runBasinSweep (source pins)", () => {
  const src = readFileSync(new URL("../app/api/workers/ais-sweep/route.ts", import.meta.url), "utf8");
  assert.ok(src.includes('basin: z.string().min(1).max(80).optional()'), "the body schema takes a basin");
  assert.ok(src.includes('mode: z.enum(["monitoring", "census"]).optional()'), "and the mode");
  assert.ok(/runBasinSweep\(db, provider, parsed\.data\.basin!/.test(src), "the basin branch runs the doctrine-row sweep");
});
