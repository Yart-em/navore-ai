/**
 * golden-QA loop 7 (2026-08-25, the live autopsy of run bc4560f0, order
 * 2495ce57 — Novorossiysk→Bizerte wheat, SPOT, the cancelling X49.3-
 * SYNTHESIZED to 2026-09-04). Two defects found live, two fixes:
 *
 *   1. THE ISOCHRONE'S CAPTURE TOPOLOGY LEAKED (32 golden hulls NOWHERE).
 *      On the run's reach_basins (budget 2,856 nm) the EXTENT caps bound,
 *      not the budget — east_med painted 420 nm of a basin whose anchor
 *      alone stands 498 nm off the Beirut roads, with 1,605 nm of budget
 *      left — and the central Mediterranean had NO basin: a hull in the
 *      Malta channel (33.03, 16.99) stood 435 nm off the east_med anchor
 *      and 674 nm off the west_med one, captured by nothing. The extents
 *      are re-measured as the anchor-to-basin-edge max span (the basis
 *      named per basin in lib/ais/isochrone.ts — an extent too small to
 *      cover its own basin is a topology bug, named as such), and
 *      central_med joins the graph with its corridor legs.
 *   2. A SYNTHESIZED CANCELLING GATED HARD (the laycan/sea drops). REK
 *      GRACE hard-dropped at laycan missing the INFERRED cancelling by ONE
 *      day; MJ MASSA / DS MYKONOS / ASTORIA hard-dropped at sea_feasibility
 *      on an ASSUMED corridor (the cache dark for their legs) vs the
 *      synthesized cancelling. On a STATED cancelling those drops are
 *      correct; on a synthesized one ("try vessels dates") the window bends
 *      to the tonnage: the hull SURVIVES as a flagged candidate, demoted
 *      below every in-window candidate, and the would-be drop rides the
 *      run's dropped ledger with soft: true. INERT gates keep their
 *      pass+count. The rule's one doctrine home is the sea-gate module's
 *      cancellingGateFor — the funnel's laycan stage and the X49.1 sea gate
 *      both read it, the provenance threaded from the lane's X49.3 ladder
 *      (stated → synthesized → inert), never recomputed differently.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ISOCHRONE_BASINS, ISOCHRONE_CHOKEPOINTS, ISOCHRONE_STATIC_EDGES,
  budgetWalk, inCaptureSet,
} from "../lib/ais/isochrone";
import { greatCircleNm } from "../lib/engine/routing/geodesy";
import { cancellingGateFor } from "../lib/engine/matching/sea-gate";
import { runMatchingFunnel, type TonnageCandidate } from "../lib/engine/matching/funnel";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const DAY = 86_400_000;
const NOW = new Date("2026-08-25T00:00:00.000Z"); // the live run's date
const TUAPSE = { lat: 44.1, lon: 39.08 };
const NOVO = { lat: 44.72, lon: 37.77, label: "RUNVS" };
/** the golden hole — the Malta-channel hull's fix on the autopsied run */
const MALTA_POINT: [number, number] = [33.03, 16.99];

const basin = (key: string) => {
  const b = ISOCHRONE_BASINS.find((x) => x.key === key);
  assert.ok(b, `basin ${key} exists`);
  return b!;
};

/* ── 1. the extents re-measured to each basin's OWN span ──────────────── */

test("loop 7 topology: east_med reaches its own eastern shore — the anchor-to-Beirut/Mersin arithmetic pinned", () => {
  const east = basin("east_med");
  const beirut = Math.round(greatCircleNm([east.lat, east.lon], [33.9, 35.5]));
  const mersin = Math.round(greatCircleNm([east.lat, east.lon], [36.8, 34.6]));
  assert.equal(beirut, 498, "the Crete-side anchor to the Beirut roads — the live cap (420) sat BELOW its own basin: the topology bug");
  assert.equal(mersin, 463, "…and to Mersin");
  assert.ok(east.extentNm >= beirut && east.extentNm >= mersin, "the extent reaches the eastern shore it caps");
  assert.equal(east.extentNm, 540, "the re-measured cap — the shore's max span (Iskenderun 531) rounded up");
  // west_med grew to its own western gate water the same way
  const west = basin("west_med");
  assert.equal(Math.round(greatCircleNm([west.lat, west.lon], [35.95, -5.6])), 497, "the anchor to the Gibraltar water");
  assert.equal(west.extentNm, 500, "was 450 — short of its own basin's edge");
  // red_sea: the Suez end the budget enters through is covered with margin
  const red = basin("red_sea");
  assert.equal(Math.round(greatCircleNm([red.lat, red.lon], [29.95, 32.55])), 495, "the mid-Red-Sea anchor to the Suez roads");
  assert.ok(red.extentNm >= 495, "red_sea reaches its Suez end");
});

test("loop 7 topology: central_med exists with its corridor legs, and its circle covers the Malta-channel point", () => {
  const c = basin("central_med");
  assert.deepEqual({ lat: c.lat, lon: c.lon }, { lat: 35.6, lon: 14.3 }, "the Malta-channel anchor");
  const span = Math.round(greatCircleNm([c.lat, c.lon], MALTA_POINT));
  assert.equal(span, 204, "the golden hole's span from the basin's own anchor");
  assert.ok(c.extentNm >= span, "the extent covers the channel — never below its own basin again");
  const edges = new Set(ISOCHRONE_STATIC_EDGES.map(([a, b]) => `${a}|${b}`));
  for (const leg of ["east_med|central_med", "central_med|sicily", "central_med|west_med"]) {
    assert.ok(edges.has(leg), `corridor ${leg} rides the graph (one cached vendor route, bought once ever)`);
  }
  // the hole, proven real before the fix: the point stood outside BOTH old
  // Med circles — nowhere on 32 golden hulls
  assert.ok(Math.round(greatCircleNm([34.6, 25.5], MALTA_POINT)) > 420, "435 nm off the east_med anchor — outside the old 420 cap");
  assert.ok(Math.round(greatCircleNm([37.8, 4.5], MALTA_POINT)) > 450, "674 nm off the west_med anchor — outside the old 450 cap");
});

/* ── 2. the walk: captured when the budget reaches it, excluded when not ── */

/** the connectivity graph: every leg the walk can ask for at great-circle
 *  × 1.15 (the x52-9 pattern — these pins are TOPOLOGY; the doctrine sea-nm
 *  numbers live in x49-2's strict table) */
function gcGraph(pol: { lat: number; lon: number }) {
  const nodes = new Map<string, { lat: number; lon: number }>();
  nodes.set("pol", pol);
  for (const c of ISOCHRONE_CHOKEPOINTS) nodes.set(c.key, c);
  for (const b of ISOCHRONE_BASINS) nodes.set(b.key, b);
  const legs = new Map<string, { nm: number; waypoints: [number, number][] | null }>();
  const addLeg = (a: string, b: string) => {
    const na = nodes.get(a)!, nb = nodes.get(b)!;
    legs.set(`${a}|${b}`, { nm: Math.round(greatCircleNm([na.lat, na.lon], [nb.lat, nb.lon]) * 1.15), waypoints: null });
  };
  for (const [a, b] of ISOCHRONE_STATIC_EDGES) addLeg(a, b);
  for (const c of ISOCHRONE_CHOKEPOINTS) addLeg("pol", c.key);
  for (const b of ISOCHRONE_BASINS) addLeg("pol", b.key); // every spoke the walk could ask for
  return legs;
}

const circlesOf = (walk: ReturnType<typeof budgetWalk>) =>
  walk.basins.map((b) => ({ lat: b.center.lat, lon: b.center.lon, radius_nm: b.radius_nm, basin: b.basin }));

test("loop 7 topology: the Malta-channel point is captured when the budget reaches it — and nowhere when it doesn't", () => {
  const span = greatCircleNm([35.6, 14.3], MALTA_POINT); // ~204 nm from the central_med anchor
  // the live run's shape: a 2,856 nm budget from Novorossiysk
  const live = budgetWalk({ pol: NOVO, budgetNm: 2856, speedKn: 13.5, legs: gcGraph(NOVO) });
  const central = live.basins.find((b) => b.basin === "central_med");
  assert.ok(central, "the central Med IS swept on the live budget — it was nowhere on run bc4560f0");
  assert.ok(central!.radius_nm >= span, `the basin circle (${central!.radius_nm} nm) covers the channel point (${Math.round(span)} nm)`);
  assert.ok(inCaptureSet(circlesOf(live), MALTA_POINT[0], MALTA_POINT[1]), "the golden hull's water is captured");
  // a thin budget never reaches the basin — the budget decides, named, and
  // the point stays honestly nowhere
  const thin = budgetWalk({ pol: NOVO, budgetNm: 900, speedKn: 13.5, legs: gcGraph(NOVO) });
  assert.ok(
    thin.excluded.some((x) => x.basin === "central_med" && x.reason.includes("budget exhausted")),
    "when the budget doesn't reach it the exclusion is named with its arithmetic",
  );
  assert.ok(!inCaptureSet(circlesOf(thin), MALTA_POINT[0], MALTA_POINT[1]), "…and no swept circle covers the point");
});

test("loop 7 topology: the X49.2 acceptance stays green — Tuapse sweeps THROUGH Suez into the Red Sea; Jeddah captured, Bengal never", () => {
  // D = 8 ballast days × 13.5 kn × 24 — the reachability module's own
  // arithmetic (the 10-day Tuapse window less the 2 d load slack)
  const D = 8 * 13.5 * 24;
  const walk = budgetWalk({ pol: { ...TUAPSE, label: "RUTUA" }, budgetNm: D, speedKn: 13.5, legs: gcGraph(TUAPSE) });
  const swept = new Set(walk.basins.map((b) => b.basin));
  const red = walk.basins.find((b) => b.basin === "red_sea");
  assert.ok(red, "the Red Sea basin is swept");
  assert.deepEqual(red!.via, ["suez"], "the walk went through the Suez node — the acceptance");
  for (const k of ["black_sea", "aegean", "east_med", "central_med", "west_med", "red_sea"]) {
    assert.ok(swept.has(k), `${k} swept — the grown extents never shrink the in-budget set`);
  }
  // the far basins stay the budget's exclusions, named (the Gulf stays out of
  // THIS pin: on a great-circle-scaled graph the Hormuz-via-Suez sea leg is
  // understated by construction — its realistic exclusion is x49-2's pin)
  for (const far of ["arabian_sea", "bay_of_bengal", "n_europe", "baltic", "w_africa", "us_gulf", "us_east", "n_brazil", "w_s_america"]) {
    assert.ok(!swept.has(far), `${far} never enters — the budget is exhausted basins earlier`);
    assert.ok(walk.excluded.some((x) => x.basin === far && x.reason.includes("budget exhausted")), `${far}'s exclusion is the budget's, named`);
  }
  const circles = circlesOf(walk);
  assert.ok(inCaptureSet(circles, 21.6, 39.2), "a northbound hull off Jeddah is captured — through Suez");
  assert.ok(inCaptureSet(circles, MALTA_POINT[0], MALTA_POINT[1]), "the Malta channel is captured on the 10-day Tuapse window too");
  assert.ok(!inCaptureSet(circles, 22.15, 91.72), "Chittagong-class water never enters");
});

/* ── 3. the soft gate: the window's provenance decides hard vs soft ────── */

test("loop 7: the gate rule's doctrine home — stated drops, synthesized bends, inert never reaches it", () => {
  assert.equal(cancellingGateFor("stated"), "drop", "a STATED cancelling hard-drops, exactly as today");
  assert.equal(cancellingGateFor("synthesized"), "soft", "a SYNTHESIZED cancelling never hard-drops (X49.3: the window bends to the tonnage)");
  assert.equal(cancellingGateFor(null), "drop", "no provenance reads as stated — the inert gate never reaches the branch (its sentinel admits all)");
});

test("loop 7 soft gate (the funnel's laycan stage): ETA one day past a SYNTHESIZED cancelling → survives flagged, the drop recorded soft; STATED hard-drops unchanged", () => {
  // REK GRACE's live shape: a real ballast leg on the baked grid
  // (Santos→Alexandria), her ETA missing the cancelling by ONE day
  const REK: TonnageCandidate = { name: "REK GRACE", dwt: 56732, built_year: 2013, open_port: "BRSSZ", open_date: "2026-08-20", confidence: 0.9 };
  const base = { qty_mt: 45000, load_port: "EGALY", laycan_from: "2026-08-25", min_dwt: 40000, max_dwt: 65000 };
  const probe = runMatchingFunnel({ ...base, laycan_to: "2026-12-31" }, [REK], { now: NOW });
  assert.equal(probe.survivors.length, 1, "on a wide window she is a clean survivor — the probe only learns her ETA");
  const eta = probe.survivors[0].eta_date!;
  // the cancelling ONE day before her ETA — the autopsy's one-day miss
  const cancelling = new Date(Date.parse(eta) - DAY).toISOString().slice(0, 10);
  const req = { ...base, laycan_to: cancelling };

  // STATED (explicit, and the pre-loop-7 default) — the hard drop stands
  for (const source of [undefined, "stated" as const]) {
    const hard = runMatchingFunnel(req, [REK], { now: NOW, ...(source ? { laycan_source: source } : {}) });
    assert.equal(hard.survivors.length, 0, "a stated cancelling hard-drops her — exactly as today");
    assert.equal(hard.dropped.length, 1);
    assert.equal(hard.dropped[0].stage, "laycan");
    assert.equal(hard.dropped[0].soft ?? false, false, "a hard drop carries no soft marker");
    assert.match(hard.dropped[0].reason, /past laycan/);
  }

  // SYNTHESIZED — the window bends to the tonnage
  const soft = runMatchingFunnel(req, [REK], { now: NOW, laycan_source: "synthesized" });
  assert.equal(soft.survivors.length, 1, "she SURVIVES — 'try vessels dates' is not a hard wall");
  const s = soft.survivors[0];
  assert.equal(s.outside_synthesized_window, true, "the demotion marker rides the survivor");
  assert.ok(s.eta_date != null && s.ballast_nm != null, "she prices and ranks like any survivor — never a blank-scored keep");
  assert.ok(
    s.flags.some((f) => f.includes("outside the prompt window (synthesized basis — the desk decides)") && f.includes("past laycan")),
    "the flag names what happened and who decides",
  );
  assert.equal(soft.dropped.length, 1, "the would-be drop is still recorded…");
  assert.equal(soft.dropped[0].stage, "laycan");
  assert.equal(soft.dropped[0].soft, true, "…soft — the audit trail keeps the truth (QA loop 5's visible drops)");
  assert.match(soft.dropped[0].reason, /past laycan/, "the SAME reason a stated cancelling would have carried");
  assert.equal(soft.stages.laycan.out, 1, "she counts as surviving the stage — the soft entry is the ledger's truth, not a disappearance");
});

/* ── 4. the lane-level law (the X49.1 sea gate + the board's demotion) ──── */

function testEnv(over: Partial<LaneEnv> = {}): LaneEnv {
  return {
    now: NOW,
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

/** the live order's shape: Novo→Bizerte wheat, SPOT — the cancelling is the
 *  X49.3 synthesis (lane-run stamps this from the doctrine) */
const LIVE_ORDER: LaneOrder = {
  qty_mt: 61000, tolerance: null, option_direction: null,
  stowage_factor: 0.55, commodity: "wheat",
  load_port: "RUTUA", load_coords: TUAPSE,
  disch_port: "NLRTM", laden_nm: 1500,
  laycan_from: null, laycan_to: null,
  laycan_synthesized: {
    from: "2026-08-25", to: "2026-09-04", rule: "spot",
    note: "laycan 2026-08-25–2026-09-04 SYNTHESIZED from SPOT, rule today+10 (laycan_doctrine, desk-tunable) — basis prompt dates; never a stated window (X49.3)",
  },
  freight_idea_usd_mt: 22,
};

/** in-window by sea: laden, bound for Novorossiysk (vendor ETA 26 Aug + the
 *  3 d discharge allowance → free 29 Aug), the cached leg home a short hop */
const IN_WINDOW: LaneFleetRow = {
  imo: 9000701, name: "IN-WINDOW", dwt: 63800, built_year: 2014, confidence: 0.8,
  position: { lat: 44.55, lon: 37.7, status: "underway", draught_m: 12.2, dest_port_code: "RUNVS", eta_utc: "2026-08-26T00:00:00Z", course_deg: 300 },
};

/** past the synthesized cancelling BY SEA: open now at her Novorossiysk-roads
 *  fix on the first-line grid (a 65 nm hop — the funnel passes her), while
 *  the cache's leg says 4,000 nm. The x49-1-3 construction: the stubbed cache
 *  is the gate's AUTHORITY (the 4,000 stands for her true approach leg), so
 *  whatever the gate does is provably decided by the SEA number. */
const PAST_BY_SEA: LaneFleetRow = {
  imo: 9000702, name: "PAST-BY-SEA", dwt: 63800, built_year: 2013, confidence: 0.8,
  position: { lat: 44.6, lon: 37.9, status: "anchored", draught_m: 5.0 },
};

/** the cache stub keyed by the gate's ask shape: the fix-held hull asks by
 *  coordinates, the code-only discharge port by unlocode (the enrich
 *  prefetch's own keys) */
function seaCache(fixNm: number | null, codeNm: number): LaneEnv["seaRouteCacheNm"] {
  return async (from) => {
    if ("lat" in from) return fixNm == null ? null : { nm: fixNm, basis: `sea route ${fixNm.toLocaleString()} nm — vendor-routed, cached (bought once, ever)` };
    return { nm: codeNm, basis: `sea route ${codeNm.toLocaleString()} nm — vendor-routed, cached (bought once, ever)` };
  };
}

test("loop 7 soft gate (the sea gate): synthesized + a past-window cache verdict → she SURVIVES, flagged, demoted below the in-window hull, the drop soft:true", async () => {
  // the control ordering, both hulls in-window by sea: PAST-BY-SEA is the
  // BETTER candidate (open now at the fix, the shorter ballast) — she leads
  const control = await runTonnageLane(LIVE_ORDER, [IN_WINDOW, PAST_BY_SEA], testEnv({ seaRouteCacheNm: seaCache(700, 700) }));
  const ci = control.candidates.findIndex((c) => c.name === "IN-WINDOW");
  const cp = control.candidates.findIndex((c) => c.name === "PAST-BY-SEA");
  assert.ok(ci >= 0 && cp >= 0, "both aboard when both are in-window");
  assert.ok(cp < ci, "absent the gate she ranks ABOVE — the demotion below is the gate's own doing, proven by the flip");
  assert.ok(!control.candidates.some((c) => c.window_soft), "nobody carries the soft mark in-window");

  // the gated run: her cache leg says 4,000 nm — sea ETA ~9 Sep vs the
  // synthesized cancelling 4 Sep (end-of-day)
  const r = await runTonnageLane(LIVE_ORDER, [IN_WINDOW, PAST_BY_SEA], testEnv({ seaRouteCacheNm: seaCache(4000, 700) }));
  const inw = r.candidates.find((c) => c.name === "IN-WINDOW");
  const past = r.candidates.find((c) => c.name === "PAST-BY-SEA");
  assert.ok(inw && past, "BOTH survive — the synthesized window bends to the tonnage");
  assert.equal(inw!.window_soft ?? false, false, "the in-window hull carries no mark");
  assert.equal(past!.window_soft, true, "the past-window hull is marked");
  assert.ok(
    past!.flags.some((f) => f.includes("outside the prompt window (synthesized basis — the desk decides)") && /sea ETA ~\d+ \w+ vs synthesized cancelling 4 Sep/.test(f)),
    "the flag carries her sea ETA, the synthesized cancelling, and who decides",
  );
  assert.ok(
    r.candidates.indexOf(inw!) < r.candidates.indexOf(past!),
    "the demotion: she ranks BELOW the in-window candidate she beat in the control — never a fabricated score",
  );
  const drop = r.dropped.find((d) => d.name === "PAST-BY-SEA" && d.stage === "sea_feasibility");
  assert.ok(drop, "the would-be drop rides the ledger");
  assert.equal(drop!.soft, true, "soft — what WOULD have dropped on a stated cancelling");
  assert.ok(drop!.reason.includes("4,000"), "the sea distance is named on the ledger entry");
  assert.ok(!r.dropped.some((d) => d.name === "PAST-BY-SEA" && d.soft !== true), "no HARD drop for her anywhere on the run");
  assert.equal(r.stages.gates_inert, 0, "a synthesized cancelling armed the gate — not inert");
});

test("loop 7 soft gate: a STATED cancelling + the same past-window sea verdict → the hard drop stands, unchanged", async () => {
  const stated: LaneOrder = { ...LIVE_ORDER, laycan_from: "2026-08-25", laycan_to: "2026-09-04", laycan_synthesized: null };
  const r = await runTonnageLane(stated, [IN_WINDOW, PAST_BY_SEA], testEnv({ seaRouteCacheNm: seaCache(4000, 700) }));
  const drop = r.dropped.find((d) => d.name === "PAST-BY-SEA");
  assert.ok(drop, "she drops — the stated cancelling is a hard wall");
  assert.equal(drop!.stage, "sea_feasibility");
  assert.equal(drop!.soft ?? false, false, "a hard drop carries no soft marker");
  assert.match(drop!.reason, /vs stated cancelling 4 Sep/, "the stated source is named");
  assert.ok(![...r.candidates, ...r.unpriced].some((c) => c.name === "PAST-BY-SEA"), "she is nowhere on the board");
  assert.ok(r.candidates.some((c) => c.name === "IN-WINDOW"), "the in-window hull stands");
});

test("loop 7 soft gate: synthesized + an ASSUMED-corridor verdict (the cache dark for her leg) → survives flagged, no ETA quoted", async () => {
  // DS MYKONOS / ASTORIA's live shape: the enrich prefetch never bought her
  // leg, so the verdict runs on the named corridor estimate — and past the
  // synthesized cancelling that estimate STILL must not hard-kill her.
  // Far enough that the assumed corridor (great-circle × 1.3) lands past the
  // cancelling's end-of-day, while the first-line grid keeps the funnel's
  // own laycan stage out of the way (her grid ETA sits inside the window).
  const CORRIDOR_PAST: LaneFleetRow = {
    imo: 9000703, name: "ASTORIA-SHAPE", dwt: 63800, built_year: 2012, confidence: 0.8,
    position: { lat: 34.0, lon: -9.0, status: "anchored", draught_m: 5.0 },
  };
  const r = await runTonnageLane(LIVE_ORDER, [IN_WINDOW, CORRIDOR_PAST], testEnv({ seaRouteCacheNm: seaCache(null, 700) }));
  const c = [...r.candidates, ...r.unpriced].find((x) => x.name === "ASTORIA-SHAPE");
  assert.ok(c, "she SURVIVES — an assumed corridor vs a synthesized cancelling is a desk decision, never a hard kill");
  assert.equal(c!.window_soft, true, "marked for the demotion");
  assert.equal(c!.eta_date ?? null, null, "no cache row → NO ETA in any composed message (X49.1's message rule stands on a soft survivor)");
  assert.ok(
    c!.flags.some((f) => f.includes("ASSUMED") && f.includes("corridor factor") && f.includes("outside the prompt window (synthesized basis — the desk decides)")),
    "the flag names the assumed corridor AND the synthesized basis",
  );
  const drop = r.dropped.find((d) => d.name === "ASTORIA-SHAPE" && d.stage === "sea_feasibility");
  assert.ok(drop, "the would-be drop is recorded");
  assert.equal(drop!.soft, true);
  assert.ok(drop!.reason.includes("ASSUMED"), "the ledger entry says the corridor was assumed, never presented as sea");
  assert.ok(r.candidates.some((x) => x.name === "IN-WINDOW"), "the cache-served in-window hull stands unaffected");
});

test("loop 7: the INERT gate keeps its pass+count — nobody drops, nothing is marked soft", async () => {
  const inert: LaneOrder = { ...LIVE_ORDER, laycan_synthesized: null }; // no stated window, nothing synthesized
  const r = await runTonnageLane(inert, [IN_WINDOW, PAST_BY_SEA], testEnv({ seaRouteCacheNm: seaCache(4000, 700) }));
  assert.equal(r.stages.gates_inert, 1, "the inert gate counts itself on the run stats");
  assert.ok(r.headlines.some((h) => /feasibility gate INERT/.test(h)), "the headline says the gate could not cancel");
  assert.equal(r.dropped.filter((d) => d.stage === "sea_feasibility").length, 0, "no sea-gate drop without a cancelling");
  assert.ok(!r.dropped.some((d) => d.soft === true), "no soft entries — the inert gate gates nothing");
  assert.ok(![...r.candidates, ...r.unpriced].some((c) => c.window_soft === true), "no soft marks");
  const past = [...r.candidates, ...r.unpriced].find((c) => c.name === "PAST-BY-SEA");
  assert.ok(past, "the 4,000 nm hull passes UNTESTED — the inert count says so, never a silent pass");
  assert.ok(past!.flags.some((f) => /sea feasibility INERT/.test(f)), "the inert state is legible on her verdict");
});

/* ── 5. the wiring pins (the qa-loop source-pin doctrine) ─────────────── */

test("loop 7 wiring: the re-measure basis and the central-Med basin ride the isochrone; the soft law has ONE doctrine home; the ledger carries soft", () => {
  const iso = read("../lib/ais/isochrone.ts");
  assert.ok(iso.includes('key: "central_med"'), "the Malta-channel basin rides the graph");
  assert.match(iso, /topology bug/, "the extent re-measure names the defect class");
  assert.ok(iso.includes("anchor-to-basin-edge"), "the re-measure basis is documented on the basin table");

  const gate = read("../lib/engine/matching/sea-gate.ts");
  assert.ok(gate.includes("cancellingGateFor"), "stated-hard / synthesized-soft has ONE doctrine home");

  const funnel = read("../lib/engine/matching/funnel.ts");
  assert.ok(funnel.includes("laycan_source"), "the funnel's laycan stage takes the provenance threaded in — never recomputed");
  assert.ok(funnel.includes("cancellingGateFor"), "…reading the same law as the sea gate");
  assert.ok(funnel.includes("soft: true"), "the funnel records the would-be drop soft");
  assert.ok(funnel.includes("outside_synthesized_window"), "the survivor carries the demotion marker");

  const lane = read("../lib/engine/matching/x40-lane.ts");
  assert.ok(lane.includes("laycan_source: cancellingSource"), "the X49.3 ladder's provenance rides lane-run's stamp into the funnel");
  assert.ok(lane.includes("cancellingGateFor(cancellingSource)"), "the sea gate reads the same law at its own drop branch");
  assert.ok(lane.includes("window_soft"), "the soft survivor is marked…");
  assert.ok(lane.includes("outside the prompt window (synthesized basis — the desk decides)"), "…and the flag says who decides");

  const run = read("../lib/engine/matching/lane-run.ts");
  assert.ok(run.includes("soft?: boolean"), "the persisted dropped ledger carries the soft marker — QA loop 5's visibility keeps the truth");
});
