/**
 * X49.1 + X49.3 — the TIRYANDAFIL fixes (2026-08-13, found live and
 * expensive: cited as a fit for a Tuapse barley stem while laden in
 * Chittagong — 2,913 nm great-circle, 5,286 nm by sea via Suez, ETA ~6 Sep
 * on a SPOT cargo; 87 of 189 "willing" hulls understated by >400 nm, 29
 * optimistic by 7–12 days):
 *
 *   X49.1 — the lane's feasibility gate routes by SEA, per hull: the
 *     PERMANENT sea_route_cache (cache-only at price, X44.13b) times every
 *     candidate from her free position (the X40 likely-open origin) to the
 *     load port; ETA = free date + nm/speed + chokepoint tolls; gated
 *     against the cancelling (stated or synthesized — the source named).
 *     The sea-routed ETA is the ONLY ETA that may reach a composed message:
 *     a cache miss OMITS the date (named), and the corridor-factor fallback
 *     (×1.3, assumed) feeds the verdict only. The enrich phase's prefetch
 *     buys the gate's legs (free-position → POL) on the same 60 s budget.
 *   X49.3 — a spot laycan SYNTHESIZES its cancelling (laycan_doctrine,
 *     desk-tunable per basin/size), stamped laycan_synthesized; an order
 *     with neither a stated nor a synthesizable cancelling runs the gate
 *     INERT — counted (gates_inert on the run stats), never a silent pass.
 *
 * golden-QA loop 7 (2026-08-25, run bc4560f0) amends the DROP law: the gate
 * still VERDICTS against the synthesized cancelling exactly as pinned here,
 * but a past-window verdict hard-drops only on a STATED cancelling — on a
 * synthesized one ("try vessels dates") the hull SURVIVES, flagged and
 * demoted, the would-be drop recorded soft:true. The acceptance below pins
 * the amended law; qa-loop7 pins the whole rule (stated hard, synthesized
 * soft, inert counted).
 *
 * Construction note for the lane-level pins: the funnel's grid leg is held
 * SMALL and IDENTICAL across variants (the hull opens off Novorossiysk, a
 * 75 nm grid hop to Tuapse), while the sea-route cache is the stubbed
 * authority carrying the TIRYANDAFIL-class numbers (5,286 vs 2,913). Only
 * the cache number varies — so whatever the gate does is provably decided
 * by the SEA number, never the first-line one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  CHOKEPOINT_TOLLS, GC_TO_SEA_CORRIDOR_FACTOR, SEA_GATE_BUFFER_D,
  chokepointTollDays, seaGateVerdict, fmtDay, isoDay,
} from "../lib/engine/matching/sea-gate";
import { synthesizeCancelling, basinKeyForPoint, __resetLaycanDoctrineCache } from "../lib/engine/matching/laycan-inference";
import { selectGatePrefetchLegs, routePrefetchBudgeted, type ProPollCohortEntry, type RoutePrefetchLeg } from "../lib/engine/matching/lane-run";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";
import { greatCircleNm } from "../lib/engine/routing/geodesy";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const DAY_MS = 86_400_000;
const NOW = "2026-08-13T00:00:00.000Z";
const NOW_MS = Date.parse(NOW);

/* Tuapse — gazetteer-only for the baked graph, so the order carries its
 * coordinates (the lane-run wiring does the same from load_lat/load_lon) */
const TUAPSE = { lat: 44.1, lon: 39.08 };

/** the TIRYANDAFIL-class sea leg: 5,286 nm via Suez (the vendor's answer,
 *  stubbed into the cache) — waypoints cross the Suez box and nothing else */
const SUEZ_WAYPOINTS: [number, number][] = [
  [91.72, 22.15], [80.0, 10.0], [43.0, 12.5], [32.5, 29.95], [32.35, 31.25],
  [29.5, 34.9], [31.0, 39.0], [37.0, 44.0], [39.08, 44.1],
];

function testEnv(over: Partial<LaneEnv> = {}): LaneEnv {
  return {
    now: new Date(NOW),
    routeNm: (a, b) => routeBetween(a as PortRef, b as PortRef).distance_nm,
    resolvePort: (t) => {
      const k = t.trim().toUpperCase();
      return ["RUNVS", "NLRTM", "BDCGP"].includes(k) ? k : null;
    },
    classHire: () => ({ hire_usd_day: 17200, basis: "test hire (assumed)" }),
    bunkerPrice: () => ({ usd: 620, basis: "test bunker" }),
    indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 17000, basis: "test index (assumed)" }),
    warRisk: () => ({ usd: 0, basis: "test: no war risk" }),
    portCosts: () => ({ usd: 50000, basis: "test ports" }),
    riskZone: () => ({ level: null, note: "test: no rated risk" }),
    ...over,
  };
}

/** the Tuapse barley stem, SPOT — no stated window; the cancelling is the
 *  X49.3 synthesis (lane-run stamps this from the doctrine) */
const SPOT_ORDER: LaneOrder = {
  qty_mt: 61000, tolerance: null, option_direction: null,
  stowage_factor: 0.55, commodity: "barley",
  load_port: "RUTUA", load_coords: TUAPSE,
  disch_port: "NLRTM", laden_nm: 1500,
  laycan_from: null, laycan_to: null,
  laycan_synthesized: {
    from: "2026-08-13", to: "2026-08-30", rule: "spot",
    note: "laycan 2026-08-13–2026-08-30 SYNTHESIZED from SPOT, rule today+17 (laycan_doctrine, desk-tunable) — basis prompt dates; never a stated window (X49.3)",
  },
  freight_idea_usd_mt: 22,
};

/** laden, bound for her discharge port, free 17 Aug (vendor ETA 14 Aug + the
 *  3 d discharge allowance) — the TIRYANDAFIL shape */
const TIRYANDAFIL: LaneFleetRow = {
  imo: 9000491, name: "TIRYANDAFIL", dwt: 63800, built_year: 2014, confidence: 0.8,
  position: { lat: 44.55, lon: 37.7, status: "underway", draught_m: 12.2, dest_port_code: "RUNVS", eta_utc: "2026-08-14T00:00:00Z", course_deg: 300 },
};

/* ── X49.1 — the acceptance: the sea number gates, not the circle ─────── */

test("X49.1 acceptance: 5,286 sea-nm from the load on a spot stem → the sea number gates — SOFT on the synthesized cancelling (golden-QA loop 7)", async () => {
  const asks: { from: unknown; to: unknown }[] = [];
  const env = testEnv({
    seaRouteCacheNm: async (from, to) => {
      asks.push({ from, to });
      // the gate's ask: her open port (code-only) → the load port's coords
      return { nm: 5286, basis: "sea route 5,286 nm — vendor-routed, cached (bought once, ever)", waypoints: SUEZ_WAYPOINTS };
    },
  });
  const r = await runTonnageLane(SPOT_ORDER, [TIRYANDAFIL], env);
  // golden-QA loop 7 (run bc4560f0): this order's cancelling is X49.3-
  // SYNTHESIZED (SPOT → the doctrine window). The pre-loop-7 law hard-dropped
  // her here — that was the autopsy's own defect (MJ MASSA / DS MYKONOS /
  // ASTORIA, dropped on an inferred window). Now the would-be drop rides the
  // ledger soft:true and she SURVIVES, flagged and demoted.
  const drop = r.dropped.find((d) => d.name === "TIRYANDAFIL");
  assert.ok(drop, "the would-be drop is recorded — the sea verdict, not the grid's 75 nm hop");
  assert.equal(drop.stage, "sea_feasibility", "the drop is the sea gate's, not the funnel's laycan stage");
  assert.equal(drop.soft, true, "a SYNTHESIZED cancelling never hard-drops — the entry says what WOULD have dropped (the audit trail keeps the truth)");
  assert.match(drop.reason, /sea ETA ~6 Sep vs synthesized cancelling 30 Aug/, "the numbers ride the reason");
  assert.ok(drop.reason.includes("5,286"), "the sea distance is named");
  assert.ok(drop.reason.includes("Suez convoy +1 d"), "the chokepoint toll is named");
  const c = r.candidates.find((x) => x.name === "TIRYANDAFIL");
  assert.ok(c, "she SURVIVES on the board — a synthesized window bends to the tonnage");
  assert.equal(c.window_soft, true, "marked for the demotion below in-window candidates");
  assert.ok(
    c.flags.some((f) => f.includes("sea ETA ~6 Sep vs synthesized cancelling 30 Aug") && f.includes("outside the prompt window (synthesized basis — the desk decides)")),
    "the flag carries her sea ETA, the synthesized cancelling, and who decides",
  );
  assert.equal(c.eta_date, "2026-09-06", "the cache-sourced sea ETA still stamps the message surface (X49.1) — soft is not hidden");
  // the gate's ask went from her free position (the discharge port, code-only)
  // to the load port's coordinates — the leg the enrich prefetch buys
  assert.deepEqual(asks[0], { from: { unlocode: "RUNVS" }, to: TUAPSE });
  assert.equal(r.stages.gates_inert, 0, "a synthesized cancelling armed the gate — not inert");
  assert.ok(r.headlines.some((h) => /cancelling SYNTHESIZED/.test(h) && h.includes("basis prompt dates")), "the run says the cancelling is synthesized, with its basis");
});

test("X49.1 acceptance, the control: the SAME hull at 2,913 great-circle nm would have passed — the pin proves the sea number gated", async () => {
  const env = testEnv({
    seaRouteCacheNm: async () => ({ nm: 2913, basis: "sea route 2,913 nm — vendor-routed, cached (bought once, ever)", waypoints: SUEZ_WAYPOINTS }),
  });
  const r = await runTonnageLane(SPOT_ORDER, [TIRYANDAFIL], env);
  const c = r.candidates.find((x) => x.name === "TIRYANDAFIL");
  assert.ok(c, "at 2,913 nm she passes — so the 5,286 drop above is the sea number's own verdict");
  // ETA = free 17 Aug + 2,913 nm at 12 kn + 1 d buffer + 1 d Suez toll = 12.1 d → 29 Aug
  assert.equal(c.eta_date, "2026-08-29", "the message ETA is the sea-routed one — never the funnel's grid figure");
  assert.ok(c.flags.some((f) => /sea feasibility vs synthesized cancelling 30 Aug/.test(f)), "the cancelling's source is legible on the kept verdict");
  assert.equal(r.dropped.some((d) => d.name === "TIRYANDAFIL"), false);
});

/* ── X49.3 — the synthesized cancelling and the inert gate's count ────── */

function doctrineDb(rows: Record<string, unknown>[]) {
  return {
    from(table: string) {
      assert.equal(table, "laycan_doctrine", "the synthesis reads the doctrine and nothing else");
      return { select: () => Promise.resolve({ data: rows, error: null }) };
    },
  } as unknown as SupabaseClient;
}

const DOCTRINE = [
  { term: "spot", mode: "offset_days", days_from: 0, days_to: 10 },
  { term: "prompt", mode: "offset_days", days_from: 0, days_to: 7 },
];

test("X49.3: 'spot, bss vessel's dates' synthesizes the cancelling from the doctrine — stamped, never stated-looking", async () => {
  __resetLaycanDoctrineCache();
  const r = await synthesizeCancelling(doctrineDb(DOCTRINE), {
    text: "30,000 mt barley Tuapse — laycan: spot, bss vessel's dates",
    basin: "black_sea", size_class: "supramax",
    now: new Date(NOW),
  });
  assert.ok(r, "the spot term synthesizes");
  assert.equal(r.from, "2026-08-13");
  assert.equal(r.to, "2026-08-23", "today + the doctrine's spot days_to — the trade-custom window");
  assert.equal(r.rule, "spot");
  assert.match(r.note, /SYNTHESIZED/, "the label always says synthesized");
  assert.match(r.note, /basis prompt dates/, "composed messages can say so");
  assert.match(r.note, /never looks like a stated one|never a stated window/, "a synthesized window never looks stated (X42.33o)");
  assert.match(r.note, /laycan_doctrine/, "the tunable home is named");
});

test("X49.3: per basin/size — a scoped doctrine row wins over the generic trade-custom row", async () => {
  __resetLaycanDoctrineCache();
  const db = doctrineDb([...DOCTRINE, { term: "spot_black_sea", mode: "offset_days", days_from: 0, days_to: 8 }]);
  const scoped = await synthesizeCancelling(db, { text: "spot stem", basin: "black_sea", size_class: "handysize", now: new Date(NOW) });
  assert.equal(scoped!.rule, "spot_black_sea", "the basin-scoped row applies to a Black Sea load");
  assert.equal(scoped!.to, "2026-08-21", "today+8 — the desk's per-basin tuning");
  const generic = await synthesizeCancelling(db, { text: "spot stem", basin: "usg", size_class: "handysize", now: new Date(NOW) });
  assert.equal(generic!.rule, "spot", "no scoped row for the gulf — the generic trade-custom row");
  assert.equal(generic!.to, "2026-08-23");
  assert.equal(basinKeyForPoint(TUAPSE.lat, TUAPSE.lon), "black_sea", "Tuapse scopes to the Black Sea range box");
  assert.equal(basinKeyForPoint(0, 170), null, "open Pacific scopes to nothing");
});

test("X49.3: nothing synthesizable → null (the caller counts the gate inert); an empty doctrine synthesizes NOTHING", async () => {
  __resetLaycanDoctrineCache();
  assert.equal(await synthesizeCancelling(doctrineDb(DOCTRINE), { text: "laycan first half Oct subject stem", now: new Date(NOW) }), null,
    "no spot/prompt term — nothing to synthesize");
  __resetLaycanDoctrineCache();
  assert.equal(await synthesizeCancelling(doctrineDb([]), { text: "spot", now: new Date(NOW) }), null,
    "an empty doctrine table synthesizes NOTHING — never a fallback constant (the X42.33o doctrine)");
});

test("X49.3: no stated cancelling and no synthesized window → the gate is INERT, counted, and drops NOBODY", async () => {
  const inertOrder: LaneOrder = { ...SPOT_ORDER, laycan_synthesized: null };
  const ballastNear: LaneFleetRow = {
    imo: 9000492, name: "SOZON", dwt: 63800, built_year: 2015, confidence: 0.8,
    position: { lat: 44.6, lon: 37.9, status: "anchored", draught_m: 5.0 },
  };
  const env = testEnv({
    seaRouteCacheNm: async () => ({ nm: 700, basis: "sea route 700 nm — vendor-routed, cached (bought once, ever)", waypoints: null }),
  });
  const r = await runTonnageLane(inertOrder, [ballastNear], env);
  assert.equal(r.stages.gates_inert, 1, "the inert gate counts itself on the run stats");
  assert.ok(r.headlines.some((h) => /feasibility gate INERT/.test(h) && h.includes("gates_inert=1")), "the headline says the gate could not cancel");
  const c = r.candidates.find((x) => x.name === "SOZON");
  assert.ok(c, "NO hull is dropped by the inert gate");
  assert.equal(r.dropped.filter((d) => d.stage === "sea_feasibility").length, 0, "no sea-gate drop without a cancelling");
  assert.ok(c.flags.some((f) => /sea feasibility INERT/.test(f)), "the inert state is legible on her verdict");
});

/* ── X49.1 — the chokepoint toll math ─────────────────────────────────── */

test("X49.1: ETA = free_at + sea-nm/speed + the chokepoint toll when the route crosses a tolled strait", () => {
  // firm detection over the cached route's waypoints: Chittagong → Tuapse crosses Suez
  const t = chokepointTollDays(null, null, SUEZ_WAYPOINTS);
  assert.equal(t.days, CHOKEPOINT_TOLLS.find((x) => x.key === "suez")!.days, "Suez and only Suez");
  assert.ok(t.notes[0].includes("Suez convoy") && !t.notes[0].includes("assumed"), "waypoint detection is firm");
  // the full ETA arithmetic: free 17 Aug + 5,286 nm at 12 kn + 1 d buffer + 1 d Suez toll = 20.35 d → ~6 Sep
  const v = seaGateVerdict({
    openFromMs: Date.parse("2026-08-17T00:00:00Z"),
    origin: null, originLabel: "RUNVS",
    pol: TUAPSE, polLabel: "RUTUA",
    leg: { nm: 5286, basis: "sea route 5,286 nm — vendor-routed, cached", waypoints: SUEZ_WAYPOINTS },
    speedKn: 12,
  });
  assert.equal(v.tollDays, 1.0);
  assert.equal(v.etaIso, "2026-09-06", "17 Aug + 5,286/288 + 1 + 1 = ~6 Sep — the SOW's own figure");
  assert.equal(fmtDay(v.etaMs!), "6 Sep");
  // the same leg with no tolled crossing: one day less
  const clean = seaGateVerdict({
    openFromMs: Date.parse("2026-08-17T00:00:00Z"),
    origin: null, originLabel: "RUNVS", pol: TUAPSE, polLabel: "RUTUA",
    leg: { nm: 5286, basis: "test", waypoints: [[37.9, 44.6], [39.08, 44.1]] },
    speedKn: 12,
  });
  assert.equal(clean.tollDays, 0);
  assert.equal(clean.etaIso, "2026-09-05", "no tolled crossing → no toll day");
  // the conservative corridor fallback (no waypoints stored): Med ↔ Red Sea straddles Suez
  const corridor = chokepointTollDays({ lat: 33.88, lon: 10.12 }, { lat: 20.0, lon: 38.5 }, null);
  assert.equal(corridor.days, 1.0);
  assert.ok(corridor.notes[0].includes("assumed"), "the corridor fallback labels itself assumed");
  // a Black Sea hull never routes via Suez (the region-logic bug stays dead)
  const intra = chokepointTollDays({ lat: 44.6, lon: 37.9 }, TUAPSE, null);
  assert.equal(intra.days, 0, "Novorossiysk roads → Tuapse crosses nothing");
});

/* ── X49.1 — the composed-message ETA: cache-sourced or ABSENT ────────── */

test("X49.1: the message ETA is the cache's sea ETA; a cache-miss candidate carries NO ETA — never a great-circle number", async () => {
  const near: LaneFleetRow = {
    imo: 9000493, name: "SOZON", dwt: 63800, built_year: 2015, confidence: 0.8,
    position: { lat: 44.6, lon: 37.9, status: "anchored", draught_m: 5.0 },
  };
  const far: LaneFleetRow = {
    imo: 9000494, name: "FAR-MISS", dwt: 63800, built_year: 2013, confidence: 0.8,
    position: { lat: 36.0, lon: -5.5, status: "anchored", draught_m: 5.0 },
  };
  const env = testEnv({
    seaRouteCacheNm: async (from) => {
      // SOZON's leg is in the cache (the enrich prefetch bought it); FAR-MISS's is not
      if ("lat" in from && from.lat === 44.6) {
        return { nm: 700, basis: "sea route 700 nm — vendor-routed, cached (bought once, ever)", waypoints: [[37.9, 44.6], [39.08, 44.1]] };
      }
      return null;
    },
  });
  // a STATED window this time — the cancelling source reads stated
  const stated: LaneOrder = { ...SPOT_ORDER, laycan_from: "2026-08-15", laycan_to: "2026-08-30", laycan_synthesized: null };
  const r = await runTonnageLane(stated, [near, far], env);

  const sozon = r.candidates.find((x) => x.name === "SOZON");
  assert.ok(sozon, "the Black Sea coaster keeps her place");
  // her grid ETA would be 14 Aug (72.9 nm); the message surface carries the SEA figure
  assert.equal(sozon.eta_date, isoDay(NOW_MS + (700 / (12 * 24) + SEA_GATE_BUFFER_D) * DAY_MS), "the cache-row ETA — 700 sea-nm, not the grid's 73");
  assert.equal(sozon.eta_date, "2026-08-16");
  assert.ok(sozon.flags.some((f) => f.includes("vendor-routed, cached") && /sea feasibility vs stated cancelling/.test(f)), "the sea basis and the stated cancelling ride her row");
  assert.ok(!sozon.flags.some((f) => /Suez/.test(f)), "a Black Sea hull never routes via Suez (the region-logic bug stays dead)");

  const farMiss = r.candidates.find((x) => x.name === "FAR-MISS");
  assert.ok(farMiss, "the corridor fallback keeps her — the assumed ETA clears the cancelling");
  assert.equal(farMiss.eta_date ?? null, null, "no cache row → NO ETA in any composed message (omitted, named)");
  const gc = greatCircleNm([36.0, -5.5], [TUAPSE.lat, TUAPSE.lon]);
  assert.ok(
    farMiss.flags.some((f) => f.includes("assumed") && f.includes(`${GC_TO_SEA_CORRIDOR_FACTOR}`) && f.includes(Math.round(gc * GC_TO_SEA_CORRIDOR_FACTOR).toLocaleString())),
    "the fallback labels itself assumed — great-circle × the named corridor factor, never presented as sea",
  );
  assert.ok(farMiss.flags.some((f) => f.includes("no ETA is quoted")), "the omission is named on the row");
  assert.equal(r.stages.gates_inert, 0, "a stated cancelling armed the gate");
});

/* ── X49.1 — the enrich prefetch buys the gate's legs ─────────────────── */

test("X49.1: the gate-leg cohort — discharge → POL for employed hulls, current fix → POL for ballast/idle", () => {
  const cohort: ProPollCohortEntry[] = [
    { imo: 1, name: "EMPLOYED-COORDS", nm: 10, missing: [] },
    { imo: 2, name: "EMPLOYED-CODE-ONLY", nm: 20, missing: [] },
    { imo: 3, name: "BALLAST-IDLE", nm: 30, missing: ["destination"] },
    { imo: 4, name: "WAYPOINT-BOUND", nm: 40, missing: [] },
    { imo: 5, name: "BUNKER-BOUND", nm: 50, missing: [] },
  ];
  const fixes = new Map<number, { lat: number; lon: number; destination_text: string | null }>([
    [1, { lat: 34.5, lon: 33.0, destination_text: "GEBUS" }],
    [2, { lat: 34.6, lon: 33.1, destination_text: "NOVOROSIYSK" }],
    [3, { lat: 44.6, lon: 37.9, destination_text: null }],
    [4, { lat: 56.0, lon: 9.5, destination_text: "SKAW" }],
    [5, { lat: 35.9, lon: -5.6, destination_text: "GIB BUNKERS" }],
  ]);
  const resolvedDestFor = (t: string) => ({
    GEBUS: { code: "GEBUS", lat: 33.88, lon: 10.12, purpose: "discharge_or_loading" },
    NOVOROSIYSK: { code: "RUNVO", lat: null, lon: null, purpose: "discharge_or_loading" },
    SKAW: { code: "SKAW", lat: 57.7, lon: 10.6, purpose: "discharge_or_loading" }, // a resolved WAYPOINT mark
    "GIB BUNKERS": { code: "GIGIB", lat: 36.12, lon: -5.35, purpose: "bunkering" },
  }[t] ?? null);
  const legs = selectGatePrefetchLegs(cohort, fixes, resolvedDestFor, TUAPSE, "RUTUA");
  assert.equal(legs.length, 5, "one gate leg per cohort hull — the fold's own set, bounded");
  // laden/employed: from her discharge destination (the X40 likely-open origin) to POL
  assert.deepEqual(legs[0].from, { lat: 33.88, lon: 10.12 }, "the resolution's coords when held — the gate asks the same end");
  assert.deepEqual(legs[0].to, TUAPSE, "to the order's load port coordinates");
  assert.deepEqual(legs[1].from, { unlocode: "RUNVO" }, "code-only resolution → the code the vendor places (keys match the gate's ask)");
  // ballast/idle, waypoint-bound and bunker-bound: from the current fix
  assert.deepEqual(legs[2].from, { lat: 44.6, lon: 37.9 }, "nothing declared — she frees where she sits");
  assert.deepEqual(legs[3].from, { lat: 56.0, lon: 9.5 }, "a waypoint is looked THROUGH — no leg is bought to the transit mark; the fix is her free position");
  assert.deepEqual(legs[4].from, { lat: 35.9, lon: -5.6 }, "a bunker call is not a voyage end — the fix stands");
  for (const l of legs) assert.deepEqual(l.to, TUAPSE);
});

test("X49.1: gate legs ride the same budgeted buy — deferral honest, named, re-queued", async () => {
  const legs: RoutePrefetchLeg[] = Array.from({ length: 6 }, (_, i) => ({
    imo: 500 + i, name: `GATE-${i}`, nm: i,
    from: { lat: 44.6 + i * 0.01, lon: 37.9 }, to: TUAPSE,
    destCode: "RUTUA", destText: "current fix",
  }));
  // a zero budget asks nothing and defers everything, named
  const none = await routePrefetchBudgeted(legs, { budgetMs: 0, route: async () => { throw new Error("must not be called"); } });
  assert.equal(none.deferred, 6);
  assert.deepEqual(none.deferredNames, legs.map((l) => l.name), "the unstarted gate legs are the re-queue's own list");
  // a partial budget spends from the front and stops STARTING at the deadline
  const realNow = Date.now;
  try {
    let t = 1_000;
    Date.now = () => t;
    const r = await routePrefetchBudgeted(legs, {
      budgetMs: 50, concurrency: 1,
      route: async () => { t += 20; return { nm: 300, source: "datalastic" }; },
    });
    assert.equal(r.bought, 3, "three gate legs fit the budget — the fourth never starts");
    assert.deepEqual(r.deferredNames, ["GATE-3", "GATE-4", "GATE-5"], "the tail re-queues, named");
  } finally {
    Date.now = realNow;
  }
});

/* ── the wiring pins (the qa-loop3 source-pin doctrine) ───────────────── */

test("X49.1/X49.3 wiring pins: the gate sits in the lane pass, the synthesis in lane-run, the gate legs in the enrich prefetch", () => {
  const lane = read("../lib/engine/matching/lane-run.ts");
  const x40 = read("../lib/engine/matching/x40-lane.ts");
  const gate = read("../lib/engine/matching/sea-gate.ts");

  // the sea gate: cache-only through the env hook, the corridor fallback
  // named, the message ETA cache-sourced-or-absent
  assert.ok(gate.includes("GC_TO_SEA_CORRIDOR_FACTOR"), "the named corridor factor");
  assert.ok(gate.includes("CHOKEPOINT_TOLLS"), "the chokepoint toll doctrine");
  assert.ok(x40.includes("seaGateVerdict({"), "the gate runs in the lane's candidate pass");
  assert.ok(x40.includes('stage: "sea_feasibility"'), "the drop is its own stage");
  assert.ok(x40.includes("eta_date = v.source === \"sea_cache\""), "the message ETA is cache-sourced or absent — never a great-circle number");
  assert.ok(x40.includes("gates_inert"), "the inert count rides the run stats");
  assert.ok(x40.includes("laycan_synthesized"), "the cancelling's source is legible");

  // the synthesis rides lane-run, before the lane call
  assert.ok(lane.includes("synthesizeCancelling(db"), "lane-run synthesizes the cancelling for a windowless spot stem");
  assert.ok(lane.includes("basinKeyForPoint(circleCenter.lat"), "the doctrine lookup is basin-scoped from the load");
  assert.ok(lane.indexOf("synthesizeCancelling(db") < lane.indexOf("await runTonnageLane(order"), "the cancelling exists before the lane's gates run");

  // the gate's legs ride the enrich phase's budgeted prefetch
  assert.ok(lane.includes("selectGatePrefetchLegs(cohort"), "the gate-leg cohort");
  assert.ok(lane.includes("const legs = [...employedLegs, ...gateLegs]"), "gate legs share the budgeted buy");
  assert.ok(lane.includes("routePrefetchBudgeted(legs"), "the same 60 s budget doctrine");
  assert.ok(lane.includes("gate leg(s) free-position→POL"), "the note names both leg classes");
});
