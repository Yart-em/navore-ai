/**
 * The vendor sea-route source (Datalastic /api/ext/route) behind its
 * permanent cache — and the lane's grid-first, vendor-fallback contract.
 *
 * Why it exists: the baked grid is a 0.25° raster and Rosario sits 132 nm
 * from water it believes in; the vendor routes Rosario→Puerto Cabello at
 * 4,852 nm (measured live 2026-08-09). Why it is NOT a substitution: routing
 * runs per candidate, the vendor costs ~0.5 s per call, and this codebase
 * already paid 175 s for per-row network calls once today.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { vendorSeaRouteNm, routeCacheKey } from "../lib/ais/sea-route";

const runSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");

/** the live envelope, verbatim shape */
function vendorEnvelope(nm: number) {
  return {
    ok: true,
    json: async () => ({
      meta: { success: true },
      data: { route: { type: "Feature", properties: { total_dist: nm * 1.852, total_dist_nm: nm }, geometry: { type: "LineString", coordinates: [[-60.63, -32.95], [-68.01, 10.47]] } } },
    }),
  } as unknown as Response;
}

function cacheDb(store: Map<string, { distance_nm: number }>) {
  return {
    from() {
      const chain: Record<string, unknown> = {};
      const self = () => chain as never;
      let key: string | null = null;
      chain.select = () => self();
      chain.eq = (_c: string, v: string) => { key = v; return self(); };
      chain.maybeSingle = async () => ({ data: store.get(key!) ?? null, error: null });
      chain.upsert = async (rows: { route_key: string; distance_nm: number }[]) => {
        for (const r of rows) if (!store.has(r.route_key)) store.set(r.route_key, { distance_nm: r.distance_nm });
        return { error: null };
      };
      return chain as never;
    },
  } as never;
}

test("a route is bought ONCE — the second ask and the REVERSE ask are cache hits", async () => {
  const store = new Map<string, { distance_nm: number }>();
  let calls = 0;
  const fetchImpl = (async () => { calls++; return vendorEnvelope(4852.413); }) as typeof fetch;
  const from = { lat: -32.95, lon: -60.63 }, to = { lat: 10.47, lon: -68.01 };

  const first = await vendorSeaRouteNm(cacheDb(store), from, to, { fetchImpl, apiKey: "k" });
  assert.equal(first!.source, "datalastic");
  assert.equal(Math.round(first!.distance_nm), 4852);

  const second = await vendorSeaRouteNm(cacheDb(store), from, to, { fetchImpl, apiKey: "k" });
  assert.equal(second!.source, "cache", "same pair never bought twice");

  const reverse = await vendorSeaRouteNm(cacheDb(store), to, from, { fetchImpl, apiKey: "k" });
  assert.equal(reverse!.source, "cache", "a sea route is symmetric — the reverse rides the same purchase");

  assert.equal(calls, 1, "one vendor call total across three asks");
});

test("no total_dist_nm in the envelope → REFUSED, never unit-guessed", async () => {
  const bad = (async () => ({
    ok: true,
    json: async () => ({ meta: { success: true }, data: { route: { properties: { total_dist: 8986 }, geometry: {} } } }),
  })) as unknown as typeof fetch;
  await assert.rejects(
    () => vendorSeaRouteNm(cacheDb(new Map()), { lat: 0, lon: 0 }, { lat: 1, lon: 1 }, { fetchImpl: bad, apiKey: "k" }),
    /refusing to guess units/,
    "a km figure must never be silently read as nm — that is a board wrong by 1.852",
  );
});

test("not configured → null, and the caller keeps its grid answer", async () => {
  const r = await vendorSeaRouteNm(cacheDb(new Map()), { lat: 0, lon: 0 }, { lat: 1, lon: 1 }, { apiKey: undefined, fetchImpl: (async () => { throw new Error("must not be called"); }) as never });
  assert.equal(r, null);
});

test("the cache key rounds to 2 decimals — same berth shares a row, distinct ports never collide", () => {
  assert.equal(routeCacheKey({ lat: 45.301, lon: 28.479 }, { lat: 35.5167, lon: 35.7833 }),
               routeCacheKey({ lat: 45.299, lon: 28.481 }, { lat: 35.5167, lon: 35.7833 }));
  assert.notEqual(routeCacheKey({ lat: 45.30, lon: 28.48 }, { lat: 35.52, lon: 35.78 }),
                  routeCacheKey({ lat: 45.30, lon: 28.48 }, { lat: 37.27, lon: 9.87 }));
});

test("the lane is GRID-FIRST and vendor only where the grid is blind", () => {
  assert.ok(runSrc.includes("vendorSeaRouteNm(db, asEnd(loadRef), asEnd(dischRef))"),
    "the fallback exists at the laden leg — coordinate ends and code ends alike");
  const gridTry = runSrc.indexOf("ladenNm = routeNm(loadRef as PortRef");
  const vendorTry = runSrc.indexOf("vendorSeaRouteNm(db, asEnd(loadRef)");
  assert.ok(gridTry > 0 && vendorTry > gridTry, "the in-process grid is tried FIRST — sub-ms and free");
  assert.ok(/if \(ladenNm == null && loadRef != null && dischRef != null\)/.test(runSrc),
    "the vendor fires only when the grid failed — for coordinate AND bare-code refs");
  assert.ok(runSrc.includes("VENDOR-routed"), "a vendor-routed leg says so on the run");
});

test("the ballast prefetch: bought BEFORE the funnel through the pool, consulted only on grid failure", () => {
  const funnelSrc = readFileSync(new URL("../lib/engine/matching/funnel.ts", import.meta.url), "utf8");
  // the funnel never calls the vendor — it reads a prefetched map, and only
  // after the grid failed (grid-first doctrine, and the dest-capture lesson:
  // no network calls inside a per-candidate loop)
  assert.ok(!/vendorSeaRouteNm|fetch\(/.test(funnelSrc), "the funnel makes NO network calls");
  assert.ok(/if \(!best && opts\.vendorBallastNm\)/.test(funnelSrc), "the map is consulted only when the grid found nothing");
  assert.ok(funnelSrc.includes("ballast leg VENDOR-routed"), "a vendor-routed ballast leg says so on the row");
  // the prefetch is budgeted and pooled, and its trigger is the laden leg's
  // own proof that the load port is off the raster
  assert.ok(/ladenNote\?\.includes\("VENDOR-routed"\)/.test(runSrc), "prefetch fires only for an off-raster load port");
  assert.ok(/await pool\(rows, 8, async \(row\)/.test(runSrc), "bought through the pool, bounded concurrency");
  assert.ok(/PREFETCH_BUDGET_MS = 60_000/.test(runSrc), "and wall-clock budgeted — deferred hulls stay loud");
  assert.ok(runSrc.includes("ballast prefetch: load port is off the grid's raster"), "the run reports the coverage");
});


test("a UN/LOCODE end goes to the vendor as a port param, and the resolved point HEALS the gazetteer", async () => {
  // VEPBL: resolved cleanly at registration, geo NULL in ports (5,751 rows
  // share that state). The vendor places it; the answer null-fills ports.geo.
  const geoWrites: { code: string; geo: string }[] = [];
  let urlSeen = "";
  const db = {
    from(table: string) {
      const chain: Record<string, unknown> = {};
      const self = () => chain as never;
      let patch: { geo?: string } = {};
      chain.select = () => self();
      chain.eq = (_c: string, v: string) => { if (table === "ports" && patch.geo) geoWrites.push({ code: v, geo: patch.geo }); return self(); };
      chain.maybeSingle = async () => ({ data: null, error: null });
      chain.update = (p: { geo?: string }) => { patch = p; return self(); };
      chain.is = async () => ({ error: null });
      chain.upsert = async () => ({ error: null });
      return chain as never;
    },
  } as never;
  const fetchImpl = (async (url: string) => {
    urlSeen = String(url);
    return {
      ok: true,
      json: async () => ({
        meta: { success: true },
        data: {
          from: { geometry: { coordinates: [-56.25, -35.17] } },
          to: { geometry: { coordinates: [-68.01, 10.47] } },
          route: { properties: { total_dist: 8300, total_dist_nm: 4483 }, geometry: { coordinates: [] } },
        },
      }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  const r = await vendorSeaRouteNm(db, { lat: -35.17, lon: -56.25 }, { unlocode: "VEPBL" }, { fetchImpl, apiKey: "k" });
  assert.ok(urlSeen.includes("port_unlocode_to=VEPBL"), "the code end rides as a port param");
  assert.ok(urlSeen.includes("lat_from=-35.17"), "the coordinate end stays coordinates");
  assert.equal(Math.round(r!.distance_nm), 4483);
  assert.deepEqual(geoWrites, [{ code: "VEPBL", geo: "(-68.01,10.47)" }],
    "the vendor-resolved point null-fills ports.geo — the gazetteer heals as orders run");
});
