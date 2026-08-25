/**
 * golden-QA loop 3 (2026-08-13, FINAL loop) — the three autopsy fixes from
 * the LIVE Novo→Bizerte tonnage lane (run 4a4f32ac-ce01-436b-9ebb-24c4c292e6d6,
 * tenant 997f5ebd, order efae3ea4 — the board stuck at 20/71 golden hulls):
 *
 *   1. EMPLOYED-PASSAGE ETA LEGS ROUTE VIA THE VENDOR CACHE — the
 *      discharge_timing_unverifiable killer (117 hulls, 10 goldens: OCEAN
 *      S→GEBUS, NEW LEVANT→LBKYE, AGORA→LYBEN, …). Foreign discharge ports
 *      sit off the baked routing grid, routeNmMemo threw at BOTH x40-lane
 *      sites, and the hull died "the fix is unroutable to the discharge
 *      port". The enrich phase now buys fix→destination legs into the
 *      PERMANENT sea_route_cache; price reads them CACHE-ONLY — the new
 *      cacheOnly option closes the apiKey-fallthrough hole that would have
 *      fetched even on a cache-only intent (X44.13b pinned structurally).
 *   2. THE UNRESOLVED-DESTINATION RESIDUE LOOPS BACK TO ENRICH — the
 *      discharge_port_unresolved pile (143 hulls, 4 goldens: ROYAL STAR "IY
 *      MRA", NEW SOUL "DIBAA OMAN", …). The price phase's dest-capture
 *      persisted nothing, so the texts that resolve NOWHERE never met the
 *      enrich phase's X46.3 model batch (the X47.D.33a phase-order
 *      inversion). dest_resolve_queue (0117) is the hand-off: price persists
 *      the residue, enrich drains it FIRST, a banked verdict — negative
 *      included — clears the row forever.
 *   3. THE PRO-POLL'S 60 s BUDGET IS ACTUALLY SPENT — the chunk loop's
 *      throughput is measured (per-chunk elapsed) and reported (chunks × 32
 *      imos, seconds of budget spent) on the phase response; the
 *      deferral/re-queue doctrine is unchanged.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { vendorSeaRouteNm, routeCacheKey } from "../lib/ais/sea-route";
import {
  selectProPollCohort, proPollBudgeted,
  selectRoutePrefetchCohort, routePrefetchBudgeted, queueableDestResidue, destQueueDrainOutcome,
  type ProPollCohortEntry, type RoutePrefetchLeg,
} from "../lib/engine/matching/lane-run";
import { resolveDestinations, normalizeDestText, type DestResolution } from "../lib/pipeline/dest-resolve";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/* ── 1. the vendor sea-route cache, price-side purity ───────────────────── */

/** the live envelope, verbatim shape (the x44-sea-route pattern) */
function vendorEnvelope(nm: number) {
  return {
    ok: true,
    json: async () => ({
      meta: { success: true },
      data: { route: { type: "Feature", properties: { total_dist: nm * 1.852, total_dist_nm: nm }, geometry: { type: "LineString", coordinates: [[30, 35], [10, 33]] } } },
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
      chain.update = () => self();
      chain.is = async () => ({ error: null });
      chain.upsert = async (rows: { route_key: string; distance_nm: number }[]) => {
        for (const r of rows) if (!store.has(r.route_key)) store.set(r.route_key, { distance_nm: r.distance_nm });
        return { error: null };
      };
      return chain as never;
    },
  } as never;
}

test("cacheOnly: a miss makes NO fetch and returns null — X44.13b pinned at the instrument, not promised", async () => {
  const store = new Map<string, { distance_nm: number }>();
  let calls = 0;
  const fetchImpl = (async () => { calls++; return vendorEnvelope(2880); }) as typeof fetch;
  const from = { lat: 43.5, lon: 34.5 }, to = { lat: 33.88, lon: 10.12 };

  const miss = await vendorSeaRouteNm(cacheDb(store), from, to, { fetchImpl, apiKey: "k", cacheOnly: true });
  assert.equal(miss, null, "a cache-only miss is the answer");
  assert.equal(calls, 0, "the fetch spy never fired — the apiKey fallthrough hole is closed");

  // the hole was real: WITHOUT cacheOnly the same miss buys the leg
  const bought = await vendorSeaRouteNm(cacheDb(store), from, to, { fetchImpl, apiKey: "k" });
  assert.equal(calls, 1, "the fetch path is intact for the enrich phase's spend");
  assert.equal(bought!.source, "datalastic");
});

test("cacheOnly: a hit returns the cached nm with the cache basis — bought once, ever", async () => {
  const from = { lat: 43.5, lon: 34.5 }, to = { lat: 33.88, lon: 10.12 };
  const store = new Map([[routeCacheKey(from, to), { distance_nm: 2880.4 }]]);
  let calls = 0;
  const r = await vendorSeaRouteNm(cacheDb(store), from, to, {
    cacheOnly: true,
    fetchImpl: (async () => { calls++; return vendorEnvelope(1); }) as typeof fetch,
    apiKey: "k",
  });
  assert.equal(calls, 0);
  assert.equal(r!.source, "cache");
  assert.equal(Math.round(r!.distance_nm), 2880);
  assert.ok(r!.basis.includes("vendor-routed, cached"), "the sea-route basis the lane's flag quotes verbatim");
});

/* ── 1b. the price-phase ETA fallback at BOTH x40-lane sites ────────────── */

const NOW = "2026-08-03T00:00:00.000Z";

function testEnv(over: Partial<LaneEnv> = {}): LaneEnv {
  return {
    now: new Date(NOW),
    routeNm: (a, b) => routeBetween(a as PortRef, b as PortRef).distance_nm,
    resolvePort: (t) => {
      const k = t.trim().toUpperCase();
      return ["TRISK", "GIGIB", "BRIGI", "BRSSZ", "NLRTM"].includes(k) ? k : null;
    },
    classHire: () => ({ hire_usd_day: 17200, basis: "test hire (assumed)" }),
    bunkerPrice: () => ({ usd: 620, basis: "test bunker" }),
    indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 17000, basis: "test index (assumed)" }),
    warRisk: () => ({ usd: 0, basis: "test: no war risk" }),
    portCosts: () => ({ usd: 50000, basis: "test ports" }),
    riskZone: () => ({ level: 3, note: "test: disch is a rated risk zone" }),
    ...over,
  };
}

const ORDER: LaneOrder = {
  qty_mt: 61000, tolerance: null, option_direction: null,
  stowage_factor: 0.55, commodity: "clinker",
  load_port: "TRISK", disch_port: "NLRTM",
  laycan_from: "2026-08-05", laycan_to: "2026-08-30",
  freight_idea_usd_mt: 22,
};

/** the 117-hull defect shape: the discharge is off the baked raster, so the
 *  grid THROWS on the fix→destination leg (both bare-code and coord refs) */
const gridBlindFor = (...codes: string[]) => (a: unknown, b: unknown) => {
  const bCode = typeof b === "string" ? b : (b as { code?: string }).code;
  if (bCode != null && codes.includes(bCode)) throw new Error(`unknown port ${bCode} — off the baked raster (the run-4a4f32ac defect shape)`);
  return routeBetween(a as PortRef, b as PortRef).distance_nm;
};

test("ETA fallback: grid-throw + cache hit times the discharge over the vendor route — BOTH x40-lane sites pinned", async () => {
  // the golden shapes: resolvePort (the artifact's 178 names) never heard
  // GEBUS/DIBAA OMAN; the gazetteer deep-resolve carries the coords
  const fleet: LaneFleetRow[] = [
    // site 1 — the no-draught employed-passage branch (OCEAN S→GEBUS's shape)
    { imo: 9000201, name: "OCEAN S", dwt: 63800, built_year: 2012, confidence: 0.8,
      position: { lat: 34.5, lon: 33.0, status: "underway", draught_m: null, destination_text: "GEBUS", course_deg: 250 } },
    // site 2 — the laden branch (X40.4), draught at her marks
    { imo: 9000202, name: "LADEN-GEBUS", dwt: 64000, built_year: 2014, confidence: 0.8,
      position: { lat: 34.6, lon: 33.1, status: "underway", draught_m: 12.2, destination_text: "GEBUS", course_deg: 250 } },
    // site 1 again, a different resolved destination (NEW SOUL's "DIBAA OMAN")
    { imo: 9000203, name: "DEEP-RESOLVED", dwt: 63900, built_year: 2015, confidence: 0.8,
      position: { lat: 34.5, lon: 33.0, status: "underway", draught_m: null, destination_text: "DIBAA OMAN", course_deg: 120 } },
  ];
  const calls: { from: unknown; to: unknown }[] = [];
  const env = testEnv({
    routeNm: gridBlindFor("GEBUS", "OMDIB"),
    resolvePlaceAsync: async (t) =>
      t === "GEBUS" ? { code: "GEBUS", lat: 33.88, lon: 10.12, via: "gazetteer_name" as const, routable: true, note: null }
      : t === "DIBAA OMAN" ? { code: "OMDIB", lat: 31.46, lon: 31.79, via: "gazetteer_name" as const, routable: true, note: null }
      : { code: null, lat: null, lon: null, via: null, routable: false, note: null },
    seaRouteCacheNm: async (from, to) => {
      calls.push({ from, to });
      return { nm: 2880, basis: "sea route 2,880 nm — vendor-routed, cached (bought once, ever)" };
    },
  });
  const r = await runTonnageLane(ORDER, fleet, env);
  const timed = [...r.candidates, ...r.unpriced];
  const openPorts: Record<string, string> = { "OCEAN S": "GEBUS", "LADEN-GEBUS": "GEBUS", "DEEP-RESOLVED": "OMDIB" };
  for (const name of ["OCEAN S", "LADEN-GEBUS", "DEEP-RESOLVED"]) {
    const c = timed.find((x) => x.name === name);
    assert.ok(c, `${name} is timed through her discharge — never the unresolved pile`);
    assert.equal(c.readiness, "discharge_elsewhere_then_ballast", `${name}: the employed-passage read`);
    assert.equal(c.open_port, openPorts[name], `${name}: free at her discharge port`);
    assert.ok(c.flags.some((f) => f.includes("vendor-routed, cached") && f.includes("timed from the position fix at service speed")),
      `${name}: the sea-route basis rides the flags`);
  }
  assert.equal(r.unresolved.filter((u) => u.cause === "discharge_timing_unverifiable").length, 0,
    "the 117-hull killer is dead when the cache carries the leg");
  // the cache ask's ends: the gazetteer coords when held — EXACTLY the
  // prefetch's own preference, so the keys match by construction
  assert.deepEqual(calls[0], { from: { lat: 34.5, lon: 33.0 }, to: { lat: 33.88, lon: 10.12 } }, "fix → resolved discharge coords");
  assert.deepEqual(calls[2].to, { lat: 31.46, lon: 31.79 }, "the second destination's coords");
  // the ETA math, exact: 2,880 nm at 12 kn = 10.0 d to the discharge, + the
  // 3 d allowance to open, + the ballast leg (the real grid) + 1 d buffer
  const ballastGe = routeBetween({ lat: 33.88, lon: 10.12, code: "GEBUS" } as PortRef, "TRISK" as PortRef).distance_nm;
  const ballastOm = routeBetween({ lat: 31.46, lon: 31.79, code: "OMDIB" } as PortRef, "TRISK" as PortRef).distance_nm;
  const freeAfter = (nm: number) => new Date(Date.parse(NOW) + 13 * 86_400_000 + (nm / 288 + 1) * 86_400_000).toISOString().slice(0, 10);
  assert.equal(timed.find((x) => x.name === "OCEAN S")!.free_at, freeAfter(ballastGe),
    "etaDischMs = now + nm/(speed×24), exactly as the grid path computes it");
  assert.equal(timed.find((x) => x.name === "LADEN-GEBUS")!.free_at, freeAfter(ballastGe), "the laden branch's X40.4 mechanics, same arithmetic");
  assert.equal(timed.find((x) => x.name === "DEEP-RESOLVED")!.free_at, freeAfter(ballastOm));
});

test("ETA fallback: a cache MISS keeps the loud unresolved — nothing is fetched, nothing is invented; a bare code asks by UN/LOCODE", async () => {
  const fleet: LaneFleetRow[] = [
    // the vendor-carried code (dest-capture's shape): no coords anywhere, so
    // the cache ask rides the code — the same end the prefetch buys
    { imo: 9000211, name: "STILL-LOUD", dwt: 63800, built_year: 2012, confidence: 0.8,
      position: { lat: 34.5, lon: 33.0, status: "underway", draught_m: null, dest_port_code: "GEBUS", destination_text: "GEBUS", course_deg: 250 } },
  ];
  const calls: { from: unknown; to: unknown }[] = [];
  const env = testEnv({
    routeNm: gridBlindFor("GEBUS"),
    seaRouteCacheNm: async (from, to) => { calls.push({ from, to }); return null; }, // the prefetch has not bought this leg (yet)
  });
  const r = await runTonnageLane(ORDER, fleet, env);
  assert.deepEqual(calls[0].to, { unlocode: "GEBUS" }, "no coords held → the code end the prefetch bought with");
  const u = r.unresolved.find((x) => x.name === "STILL-LOUD");
  assert.equal(u?.cause, "discharge_timing_unverifiable", "the pre-fix behavior stands on a cache miss — loud, never silent");
});

/* ── 1c. the enrich phase's route-leg prefetch ──────────────────────────── */

test("route prefetch cohort: dest-resolved employed-passage hulls only — waypoints, opens and unresolveds excluded", () => {
  const cohort: ProPollCohortEntry[] = [
    { imo: 1, name: "VOYAGE-END", nm: 10, missing: [] },
    { imo: 2, name: "CODE-ONLY", nm: 20, missing: [] },
    { imo: 3, name: "SKAW-BOUND", nm: 30, missing: [] },
    { imo: 4, name: "BUNKER-BOUND", nm: 40, missing: [] },
    { imo: 5, name: "NOTHING-DECLARED", nm: 50, missing: ["destination"] },
    { imo: 6, name: "UNRESOLVED-DEST", nm: 60, missing: [] },
  ];
  const fixes = new Map<number, { lat: number; lon: number; destination_text: string | null }>([
    [1, { lat: 34.5, lon: 33.0, destination_text: "GEBUS" }],
    [2, { lat: 34.6, lon: 33.1, destination_text: "NOVOROSIYSK" }],
    [3, { lat: 56.0, lon: 9.5, destination_text: "SKAW" }],
    [4, { lat: 35.9, lon: -5.6, destination_text: "GIB BUNKERS" }],
    [5, { lat: 44.6, lon: 37.9, destination_text: null }],
    [6, { lat: 44.7, lon: 38.0, destination_text: "IY MRA" }],
  ]);
  const resolvedDestFor = (t: string) => ({
    GEBUS: { code: "GEBUS", lat: 33.88, lon: 10.12, purpose: "discharge_or_loading" },
    NOVOROSIYSK: { code: "RUNVO", lat: null, lon: null, purpose: "discharge_or_loading" },
    SKAW: { code: "SKAW", lat: 57.7, lon: 10.6, purpose: "discharge_or_loading" }, // a resolved WAYPOINT mark
    "GIB BUNKERS": { code: "GIGIB", lat: 36.12, lon: -5.35, purpose: "bunkering" },
  }[t] ?? null);
  const legs = selectRoutePrefetchCohort(cohort, fixes, resolvedDestFor);
  assert.deepEqual(legs.map((l) => l.imo), [1, 2],
    "only voyage-end resolutions buy a leg — the waypoint look-through, the bunker call, the undeclared and the unresolved never do (X47.D.33c)");
  assert.deepEqual(legs[0].to, { lat: 33.88, lon: 10.12 }, "coords when the resolution carried them");
  assert.deepEqual(legs[0].from, { lat: 34.5, lon: 33.0 }, "from the fix");
  assert.deepEqual(legs[1].to, { unlocode: "RUNVO" }, "the code the vendor places when no coords are held — the price side asks the same way");
});

const legOf = (i: number): RoutePrefetchLeg => ({
  imo: 100 + i, name: `LEG-${i}`, nm: i,
  from: { lat: 40 + i * 0.01, lon: 30 }, to: { lat: 33.88, lon: 10.12 },
  destCode: "GEBUS", destText: "GEBUS",
});

test("route prefetch: the budget DEFERS and NAMES, vendor misses are named", async () => {
  const legs = Array.from({ length: 4 }, (_, i) => legOf(i));
  // a zero budget asks nothing and defers everything, named
  const none = await routePrefetchBudgeted(legs, {
    budgetMs: 0,
    route: async () => { throw new Error("must not be called"); },
  });
  assert.equal(none.bought, 0);
  assert.equal(none.deferred, 4);
  assert.deepEqual(none.deferredNames, ["LEG-0", "LEG-1", "LEG-2", "LEG-3"], "the re-queue's own list");
  // a partial budget spends from the front and stops STARTING at the deadline (serial pool, fake clock)
  const realNow = Date.now;
  try {
    let t = 1_000;
    Date.now = () => t;
    const r = await routePrefetchBudgeted(Array.from({ length: 10 }, (_, i) => legOf(i)), {
      budgetMs: 50, concurrency: 1,
      route: async () => { t += 20; return { nm: 1250, source: "datalastic" }; },
    });
    assert.equal(r.bought, 3, "three legs fit the budget — the fourth never starts");
    assert.equal(r.deferred, 7);
    assert.deepEqual(r.deferredNames, ["LEG-3", "LEG-4", "LEG-5", "LEG-6", "LEG-7", "LEG-8", "LEG-9"], "the unstarted tail is named, re-queued next slice");
  } finally {
    Date.now = realNow;
  }
  // vendor misses are named with the leg they failed
  const miss = await routePrefetchBudgeted(legs.slice(0, 2), {
    budgetMs: 60_000,
    route: async () => { throw new Error("datalastic route 429: too many requests"); },
  });
  assert.equal(miss.vendorMisses, 2);
  assert.ok(miss.errors[0].includes("LEG-0") && miss.errors[0].includes("429"), "the miss names the hull and the vendor's answer");
});

test("route prefetch idempotency: a cached leg is never re-bought — through the REAL instrument", async () => {
  const store = new Map<string, { distance_nm: number }>();
  let fetches = 0;
  const db = cacheDb(store);
  const route = async (from: { lat: number; lon: number } | { unlocode: string }, to: { lat: number; lon: number } | { unlocode: string }) => {
    const vr = await vendorSeaRouteNm(db, from, to, {
      fetchImpl: (async () => { fetches++; return vendorEnvelope(2880); }) as typeof fetch,
      apiKey: "k",
    });
    return vr != null ? { nm: vr.distance_nm, source: vr.source } : null;
  };
  const legs = Array.from({ length: 3 }, (_, i) => legOf(i));
  const first = await routePrefetchBudgeted(legs, { budgetMs: 60_000, route });
  assert.equal(first.bought, 3);
  assert.equal(first.cacheHits, 0);
  assert.equal(fetches, 3, "one vendor call per leg — the first slice buys them");
  const second = await routePrefetchBudgeted(legs, { budgetMs: 60_000, route });
  assert.equal(second.bought, 0);
  assert.equal(second.cacheHits, 3, "the re-ask is FREE — the permanent cache answers");
  assert.equal(fetches, 3, "a cached leg is never re-bought");
});

/* ── 2. the unresolved-destination residue loops back to enrich ─────────── */

test("residue predicate: only a text that resolves NOWHERE queues — ranges, open markers and artifact hits never churn the queue", () => {
  assert.equal(queueableDestResidue("IY MRA"), true, "ROYAL STAR's broadcast is the model's residue");
  assert.equal(queueableDestResidue("DIBAA OMAN"), true, "NEW SOUL's broadcast likewise");
  assert.equal(queueableDestResidue("FOR ORDERS"), false, "an open marker is a signal, not a port (X14.2b)");
  assert.equal(queueableDestResidue("TO ORDER"), false);
  assert.equal(queueableDestResidue("ECSA"), false, "a range is a membership claim (X2.6)");
  assert.equal(queueableDestResidue("GIGIB"), false, "an artifact hit never needed the queue");
});

test("drain bookkeeping: banked verdicts (negative included) and deterministic answers clear; transient failures stay, asked_at stamped", () => {
  const r = (resolved_by: DestResolution["resolved_by"]): DestResolution =>
    ({ code: null, lat: null, lon: null, purpose: "unknown", reason: null, resolved_by, note: "" });
  const byText = new Map<string, DestResolution>([
    ["freshly banked", r("model")],
    ["gazetteer hit", r("gazetteer")],
    ["flaky model call", r("unresolved")],
  ]);
  const oc = destQueueDrainOutcome(
    ["freshly banked", "gazetteer hit", "flaky model call", "negatively banked"],
    byText,
    new Set(["freshly banked", "negatively banked"]),
  );
  assert.deepEqual(oc.cleared, ["freshly banked", "gazetteer hit", "negatively banked"],
    "a banked verdict clears the row — the NEGATIVE one included, so a genuinely-unresolvable text is never re-bought; a deterministic answer never needed the model");
  assert.deepEqual(oc.asked, ["flaky model call"],
    "an unbanked transient stays queued with asked_at stamped — the X46.3 omission doctrine re-asks it");
});

/* the enrich drain, end-to-end through the REAL X46.3 orchestrator — the
 * filtering db stub and the model stub are the x46-3 pattern */
type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const ops: ((rs: Row[]) => Row[])[] = [];
      const apply = () => ops.reduce((rs, f) => f(rs), [...rows]);
      const b: Record<string, (...args: any[]) => unknown> = {};
      b.select = () => b;
      b.eq = (c: string, v: unknown) => { ops.push((rs) => rs.filter((r) => r[c] === v)); return b; };
      b.in = (c: string, vs: unknown[]) => { ops.push((rs) => rs.filter((r) => vs.includes(r[c]))); return b; };
      b.ilike = (c: string, pat: string) => {
        const re = new RegExp("^" + pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".") + "$", "i");
        ops.push((rs) => rs.filter((r) => re.test(String(r[c] ?? ""))));
        return b;
      };
      b.is = (c: string, v: unknown) => { ops.push((rs) => rs.filter((r) => (r[c] ?? null) === v)); return b; };
      for (const m of ["not", "order", "range", "gte", "lte", "lt", "gt", "neq"]) b[m] = () => b;
      b.limit = (n: number) => { ops.push((rs) => rs.slice(0, n)); return b; };
      b.maybeSingle = () => Promise.resolve({ data: apply()[0] ?? null, error: null });
      b.upsert = (p: unknown) => { for (const r of Array.isArray(p) ? p : [p]) rows.push(r as Row); return Promise.resolve({ data: null, error: null }); };
      b.insert = (p: unknown) => { for (const r of Array.isArray(p) ? p : [p]) rows.push(r as Row); return Promise.resolve({ data: null, error: null }); };
      b.update = () => b;
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: apply(), error: null }).then(ok);
      return b;
    },
  };
  return { client, tables };
}

function stubModels() {
  const REAL_FETCH = globalThis.fetch;
  const savedKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test";
  const calls: { schema: string; user: string }[] = [];
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.includes("openrouter")) {
      const body = JSON.parse(init?.body ?? "{}") as { response_format?: { json_schema?: { name?: string } }; messages?: { content?: string }[] };
      const name = body.response_format?.json_schema?.name ?? "";
      calls.push({ schema: name, user: String(body.messages?.[1]?.content ?? "") });
      // answer EVERY id in the batch, keyed by the text it carries
      const items = JSON.parse(calls[calls.length - 1].user) as { id: string; text: string }[];
      const answers = items.map((it) => it.text === "iy mra"
        ? { id: it.id, normalized_place: "TRIST", call_purpose: "discharge_or_loading", reason: "Marghera read — cargo port" }
        : { id: it.id, normalized_place: null, call_purpose: "unknown", reason: "genuinely cannot tell" });
      return new Response(JSON.stringify({
        model: "test-luna",
        choices: [{ message: { content: JSON.stringify({ items: answers }) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = REAL_FETCH;
      if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = savedKey;
    },
  };
}

test("the loop-back: queued texts ride the model batch FIRST, verdicts bank, and a negative verdict is never re-bought", async () => {
  const db = fakeDb({
    port_aliases: [],
    ports: [{ unlocode: "TRIST", name: "Trieste", geo: "(13.75,45.63)", country: "IT" }],
    dest_resolutions: [],
  });
  const stub = stubModels();
  try {
    // the enrich block's own construction: the queue drains FIRST, a window
    // text already queued is not doubled
    const queueTexts = ["iy mra", "dibaa oman"];           // price's residue, normalized at the write
    const windowTexts = ["trist", "dibaa oman"];           // the window happens to carry one of them raw
    const queuedKeys = new Set(queueTexts);
    const distinct = [...queueTexts, ...windowTexts.filter((t) => !queuedKeys.has(normalizeDestText(t)))];
    assert.deepEqual(distinct, ["iy mra", "dibaa oman", "trist"], "the queue rides FIRST; the window's duplicate folds");

    const res = await resolveDestinations(db.client as never, distinct, { tenantId: "t" });
    assert.equal(res.llmCalls, 1, "ONE batched model call over the residue");
    assert.ok(stub.calls[0].user.includes("iy mra") && stub.calls[0].user.includes("dibaa oman"),
      "the queued texts ARE the model's input — the phase-order inversion is closed");
    assert.ok(!stub.calls[0].user.includes("trist"), "the gazetteer-resolvable window text never spends a model call");
    // both verdicts banked — the positive AND the negative
    const banked = db.tables.dest_resolutions;
    assert.ok(banked.some((r) => r.normalized_text === "iy mra" && r.code === "TRIST" && r.purpose === "discharge_or_loading"),
      "the positive verdict banks, gazetteer-verified");
    assert.ok(banked.some((r) => r.normalized_text === "dibaa oman" && r.code == null && r.purpose === "unknown"),
      "the NEGATIVE verdict banks — 'cannot tell' is a bought answer");
    // and the drain's bookkeeping clears both rows
    const bankedKeys = new Set(banked.map((r) => String(r.normalized_text)));
    const oc = destQueueDrainOutcome(queueTexts, res.byText, bankedKeys);
    assert.deepEqual([...oc.cleared].sort(), ["dibaa oman", "iy mra"]);
    assert.equal(oc.asked.length, 0);
    // the repeat ask is FREE — a banked verdict is never re-bought
    const res2 = await resolveDestinations(db.client as never, ["iy mra", "dibaa oman"], { tenantId: "t" });
    assert.equal(res2.llmCalls, 0, "no second model call — the negative verdict included");
    assert.equal(res2.byText.get("dibaa oman")?.resolved_by, "model_cache");
  } finally {
    stub.restore();
  }
});

/* ── 3. the pro-poll's 60 s budget is actually spent ────────────────────── */

test("pro-poll loop: the budget is SPENT across chunks — fast chunks drain ~10×, slow chunks degrade, deferral honesty intact", async () => {
  const ask: ProPollCohortEntry[] = Array.from({ length: 320 }, (_, i) => ({
    imo: 200 + i, name: `H${i}`, nm: i, missing: ["draught"],
  }));
  const realNow = Date.now;
  try {
    // a FAST vendor: 5 s per 32-imo chunk → 10 chunks land well inside 60 s
    let t = 1_000;
    Date.now = () => t;
    const fast = await proPollBudgeted(ask, {
      budgetMs: 60_000,
      poll: async (imos) => { t += 5_000; return { fixes: imos.length, errors: [] }; },
    });
    assert.equal(fast.asked, 320, "the whole ask set drains — not the one-chunk starvation of run 4a4f32ac");
    assert.equal(fast.chunks, 10, "the chunk count is visible");
    assert.equal(fast.spentMs, 50_000, "the spend against the budget is measured");
    assert.equal(fast.deferred, 0);
    // a SLOW vendor (429 contention): one chunk eats the budget — the loop
    // degrades to today's behavior, the tail re-queues NAMED
    t = 1_000;
    const slow = await proPollBudgeted(ask, {
      budgetMs: 60_000,
      poll: async (imos) => { t += 70_000; return { fixes: imos.length, errors: [] }; },
    });
    assert.equal(slow.chunks, 1);
    assert.equal(slow.asked, 32, "one contended chunk — the observed loop-2 behavior");
    assert.equal(slow.deferred, 288);
    assert.equal(slow.deferredNames.length, 40, "the deferral naming bound stands");
    assert.equal(slow.deferredNames[0], "H32", "the unstarted tail starts where the spend stopped");
    // the deadline is the fit check: a chunk that cannot START before it never starts
    t = 1_000;
    const fit = await proPollBudgeted(ask, {
      budgetMs: 60_000,
      poll: async (imos) => { t += 25_000; return { fixes: imos.length, errors: [] }; },
    });
    assert.equal(fit.chunks, 3, "chunks start at 0 s / 25 s / 50 s — the 75 s mark is past the deadline");
    assert.equal(fit.asked, 96);
    assert.equal(fit.deferred, 224);
  } finally {
    Date.now = realNow;
  }
});

/* ── the wiring pins (the qa-loop2 source-pin doctrine) ─────────────────── */

test("wiring pins: cache-only at price, prefetch + drain + loop-back in the enrich phase, the queue persisted at price", () => {
  const lane = read("../lib/engine/matching/lane-run.ts");
  const x40 = read("../lib/engine/matching/x40-lane.ts");
  const route = read("../lib/ais/sea-route.ts");

  // the instrument: the cacheOnly guard stands BEFORE the apiKey fallthrough
  assert.ok(route.includes("if (opts.cacheOnly) return null;"), "the hole is closed");
  assert.ok(route.indexOf("opts.cacheOnly") < route.indexOf("opts.apiKey ?? process.env.DATALASTIC_API_KEY"),
    "a cache-only miss returns BEFORE any fetch intent");

  // BOTH x40-lane throw sites fall back to the cache read (X49.1's sea
  // feasibility gate is the THIRD call site — the count is a floor now)
  assert.ok((x40.match(/await env\.seaRouteCacheNm\(/g)?.length ?? 0) >= 2, "the no-draught employed-passage branch AND the laden branch both read the cache");

  // price wires the hook CACHE-ONLY
  assert.ok(lane.includes("{ cacheOnly: true }"), "price never fetches (X44.13b)");
  // the enrich phase buys: the prefetch block exists, budgeted, and reports
  assert.ok(lane.includes("routePrefetchBudgeted(legs"), "the enrich phase's route prefetch");
  assert.ok(/ROUTE_PREFETCH_BUDGET_MS = 60_000/.test(lane), "the 60 s slice budget");
  assert.ok(lane.includes("route_prefetch: routePrefetchNote"), "the counts ride the phase response");
  assert.ok(lane.indexOf("routePrefetchBudgeted(legs") < lane.indexOf("const deferredCount = staticsDeferred + proPollDeferred + routePrefetchDeferred"),
    "the prefetch drains before the next-phase decision is read");
  // the deferral cursor counts the prefetch's backlog too
  assert.ok(lane.includes("staticsDeferred + proPollDeferred + routePrefetchDeferred"), "either backlog means another enrich slice (X55.4: the loop re-calls, nothing self-fires)");

  // the loop-back: price persists the residue, enrich drains it FIRST
  assert.ok(lane.includes("queueableDestResidue(text)"), "the price-side residue predicate");
  assert.ok(lane.includes('onConflict: "tenant_id,normalized_text"'), "the persist is idempotent across runs");
  assert.ok(lane.includes("const distinct = [...queueTexts, ...windowTexts.filter"), "the queue drains FIRST, duplicates folded");
  assert.ok(lane.includes("destQueueDrainOutcome(queueTexts, res.byText, bankedKeys)"), "banked verdicts clear, transients re-ask");

  // the pro-poll loop's throughput is visible on the phase response
  assert.ok(lane.includes("pp.chunks"), "the chunk count rides the note");
  assert.ok(lane.includes("pro_poll: proPollNote"), "the loop-2 response pin stands");
});

test("migration 0117 is idempotent and carries the QA provenance", () => {
  const sql = read("../supabase/migrations/0117_dest_resolve_queue.sql");
  assert.ok(sql.includes("create table if not exists dest_resolve_queue"), "idempotent create");
  assert.ok(sql.includes("primary key (tenant_id, normalized_text)"), "the idempotency key");
  assert.ok(sql.includes("enable row level security") && sql.includes("read_all"), "RLS + the read_all policy (the 0111 pattern)");
  assert.ok(sql.includes("revoke insert, update, delete on dest_resolve_queue from anon, authenticated"), "only the service role writes");
  assert.ok(sql.includes("notify pgrst, 'reload schema';"), "the PostgREST reload");
  assert.ok(sql.includes("golden-QA loop 3"), "the X49/QA provenance comment");
  // the apply-chunks copy ships with the commit
  const chunk = read("../supabase/apply-chunks/0117_dest_resolve_queue.sql");
  assert.equal(chunk, sql, "the apply-chunks copy is byte-identical");
});
