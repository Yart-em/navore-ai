/**
 * X40 — the tonnage lane, pinned against the 3 August lessons: the derived
 * band (Kamsar bauxite), the page-cap recursion, absolute trim, laden ships
 * timed through a RESOLVED discharge port, computed money weights, the well's
 * floor rules in BOTH regimes, and fixability (the motivated ship outranks
 * the near-index modern at the charterer's idea). The lane tests run the
 * real funnel over the real routing engine with an injected environment.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deadweightBand, fetchDwtWindowReconciled, trimClass, draughtMaxUsable,
  dayRates, laycanWell, motivationDiscounts, fixabilityScore, intakeFor, ageFactor, PENDING_OPS,
} from "../lib/engine/matching/x40";
import { x40Config } from "../lib/engine/matching/x40-config";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";

/* ── X40.1 — the deadweight band ── */

test("X40.1: 61,000 mt needs 63,000 dwt, not 61,000 — constants + the commercial cap, quotable", () => {
  const b = deadweightBand({ qty_mt: 61000, stowage_factor: 0.55, laden_nm: 800 });
  assert.equal(b.constants_mt, 1300, "regional voyage");
  assert.equal(b.min_dwt, 62300, "quantity + constants — the 3 Aug lesson");
  assert.equal(b.max_dwt, Math.round(61000 * 1.10), "min/max regime: the desk's 10% deadfreight rule caps at ~110% of the stem");
  assert.equal(b.regime, "deadweight");
  assert.ok(b.notes.some((n) => n.includes("never cubes out")), "the regime is STATED, never silently assumed");
});

test("X40.1: 10% MOLOO widens the band DOWNWARD (Owners' option); MOLCHOPT does not; unconfirmed direction does not", () => {
  const moloo = deadweightBand({ qty_mt: 61000, tolerance: 0.1, option_direction: "owners", stowage_factor: 0.55, laden_nm: 800 });
  // X42.33(a2): the floor is min-declarable + REGIONAL constants in BOTH
  // branches on every leg — the multiplicative ×1.015 floor is dead
  assert.equal(moloo.min_dwt, 54900 + 1300, "min-declarable + regional constants (X42.33-a2)");
  assert.equal(moloo.max_dwt, Math.round(61000 * 1.1 * 1.11), "max-declarable × ~1.11 — the cap anchors to the TOP of the tolerance");
  assert.equal(moloo.widened_down, true);
  const molchopt = deadweightBand({ qty_mt: 61000, tolerance: 0.1, option_direction: "charterers", stowage_factor: 0.55, laden_nm: 800 });
  assert.equal(molchopt.min_dwt, moloo.min_dwt, "the declarable range is the same — the direction changes who picks, never the band's arithmetic (X42.33-a2: same min → same floor, both branches)");
  const unknown = deadweightBand({ qty_mt: 61000, tolerance: 0.1, option_direction: null, stowage_factor: 0.55, laden_nm: 800 });
  assert.ok(unknown.notes.some((n) => n.includes("UNCONFIRMED")), "the unconfirmed direction is named");
});

test("X40.1: unknown voyage → ocean constants (conservative); grain SF → cubic regime with the unknown named", () => {
  const ocean = deadweightBand({ qty_mt: 61000, stowage_factor: 0.55, laden_nm: null });
  assert.equal(ocean.constants_mt, 1680);
  assert.ok(ocean.notes.some((n) => n.includes("unknown")));
  const grain = deadweightBand({ qty_mt: 45000, stowage_factor: 1.25, laden_nm: 2000 });
  assert.equal(grain.regime, "cubic");
  assert.ok(grain.notes.some((n) => n.includes("VOLUME binds")), "hold cubic is an explicit unknown, never assumed");
  const noSf = deadweightBand({ qty_mt: 45000, stowage_factor: null, laden_nm: 2000 });
  assert.equal(noSf.regime, "unconfirmed");
});

/* ── X40.2 — the vendor page cap ── */

test("X40.2: a slice at the page cap is TRUNCATED — re-sliced finer recursively, logged, concatenated", async () => {
  const calls: string[] = [];
  const fetchWindow = async (lo: number, hi: number) => {
    calls.push(`${lo}-${hi}`);
    return hi - lo > 2500 ? Array(500).fill({ imo: 1 }) : Array(100).fill({ imo: 1 });
  };
  const { rows, reslices } = await fetchDwtWindowReconciled(60000, 70000, fetchWindow, { pageCap: 500, minWindowMt: 1000 });
  assert.equal(calls[0], "60000-70000");
  assert.equal(reslices.length, 3, "10k window split twice + one 5k half split once more");
  assert.ok(reslices.every((r) => r.includes("re-slicing")), "every re-slice is LOGGED and provable");
  assert.equal(rows.length, 400, "the hidden ships are recovered — one capped slice hid five on 3 Aug");
});

test("X40.2: a window STILL at cap at the finest slice is a loud residual, never silent", async () => {
  const { reslices } = await fetchDwtWindowReconciled(60000, 61000, async () => Array(500).fill({}), { pageCap: 500, minWindowMt: 1000 });
  assert.equal(reslices.length, 1);
  assert.ok(reslices[0].includes("STILL"), "residual truncation is admitted loudly");
});

/* ── X40.3 — trim, absolutely ── */

test("X40.3: trim reads from absolute draught banded by size class; between the bands and outside them, claim nothing", () => {
  assert.equal(trimClass(13.4, 60000), "laden", "MAESTRO's 13.4 m IS laden — the ratio said 'impossible', the absolute read says laden");
  assert.equal(trimClass(7.9, 60000), "ballast");
  assert.equal(trimClass(10.0, 60000), "unknown", "between the bands: claim nothing");
  assert.equal(trimClass(12.6, 75000), "laden");
  assert.equal(trimClass(8.4, 75000), "ballast");
  assert.equal(trimClass(9.0, 75000), "unknown");
  assert.equal(trimClass(13.0, 30000), "laden", "X42.23(a): 30k is INSIDE the new handysize band — 13.0 m ≥ 9.8 m is laden (the 51-tonne RICARDA gap is closed)");
  assert.equal(trimClass(6.5, 30000), "ballast", "the handy band's ballast edge");
  assert.equal(trimClass(8.5, 30000), "unknown", "the handy dead zone still claims nothing at the BARE classifier — context resolves it (X42.23b)");
  assert.equal(trimClass(5.0, 2000), "unknown", "below the coaster band: claim nothing still");
  assert.equal(trimClass(4.4, 5000), "ballast", "the coaster band reads too");
  assert.equal(trimClass(null, 60000), "unknown");
  assert.equal(trimClass(12.0, null), "unknown");
});

test("X40.3: current draught above 'draught_max' marks the field UNUSABLE — no ratio is ever computed", () => {
  assert.equal(draughtMaxUsable(13.4, 7.2), false, "103 of 213 ships on 3 Aug — the field is some other measure");
  assert.equal(draughtMaxUsable(13.0, 6.7), false, "DIXON");
  assert.equal(draughtMaxUsable(6.7, 7.2), true);
  assert.equal(draughtMaxUsable(null, 7.2), false);
});

/* ── X40.5 — money weights, computed ── */

test("X40.5: the idle:ballast ratio EMERGES from hire and bunkers — never constant in code", () => {
  const r = dayRates({
    hire_usd_day: 17200,
    consumption_ballast_mt_d: 23.0,
    consumption_idle_mt_d: 3.0,
    bunker_price_usd: 620,
    basis: "test basis",
  });
  assert.equal(r.ballast_day_usd, 31460);
  assert.equal(r.idle_day_usd, 19060);
  assert.equal(r.ratio, 1.65, "computed on THIS run's numbers — the desk's 3:1 intuition over-penalised ballast by ~70%");
  const cheaper = dayRates({ hire_usd_day: 17200, consumption_ballast_mt_d: 23.0, consumption_idle_mt_d: 3.0, bunker_price_usd: 400, basis: "t" });
  assert.ok(Math.abs(cheaper.ratio - r.ratio) > 0.01, "the ratio MOVES with the bunker price — it is not a constant");
});

/* ── X40.6 — the laycan well, floor rules ── */

const W = (over: Partial<Parameters<typeof laycanWell>[0]>) =>
  laycanWell({
    readiness: "open",
    free_at_ms: Date.parse("2026-08-04T00:00:00Z"),
    laycan_from_ms: Date.parse("2026-08-05T00:00:00Z"),
    laycan_to_ms: Date.parse("2026-08-16T00:00:00Z"),
    now_ms: Date.parse("2026-08-03T00:00:00Z"),
    ...over,
  });

test("X40.6: prompt laycan — the OPEN ship carries certainty (pending ops 0, no risk, prompt advantage)", () => {
  const w = W({});
  assert.equal(w.regime, "prompt");
  assert.equal(w.pending_ops, 0);
  assert.equal(w.laycan_risk, false);
  assert.equal(w.prompt_open_advantage, true, "certainty dominates on a prompt cargo");
  assert.equal(w.idle_d, 1);
});

test("X40.6: slack < k × pending ops → laycan_risk — flagged, never dropped, never a sole candidate", () => {
  const w = W({
    readiness: "discharge_elsewhere_then_ballast",
    free_at_ms: Date.parse("2026-08-14T00:00:00Z"),
  });
  assert.equal(w.pending_ops, 3);
  assert.equal(w.laycan_risk, true, "slack 2 d < 1 d × 3 pending ops");
  assert.ok(w.notes.some((n) => n.includes("never offered alone")));
});

test("X40.6: forward laycan — idle-now is bridge_or_gone and will_not_wait; the well degrades, never cliffs", () => {
  const w = W({
    laycan_from_ms: Date.parse("2026-08-25T00:00:00Z"),
    laycan_to_ms: Date.parse("2026-08-30T00:00:00Z"),
  });
  assert.equal(w.regime, "forward");
  assert.ok(w.idle_d > 20, "open now against a laycan 22 days out");
  assert.equal(w.bridge_or_gone, true, "her realistic path back is an intermediate fixture");
  assert.equal(w.will_not_wait, true, `idle ${w.idle_d} > 2τ (${2 * w.tau_d})`);
});

test("X40.6: τ is ship-specific — a distressed ship's shorter τ changes the verdict", () => {
  const calm = W({ free_at_ms: Date.parse("2026-07-30T00:00:00Z"), laycan_from_ms: Date.parse("2026-08-05T00:00:00Z"), laycan_to_ms: Date.parse("2026-08-16T00:00:00Z") });
  assert.equal(calm.will_not_wait, false, "idle 6 d ≤ 2τ at τ_market 4");
  const distressed = W({ free_at_ms: Date.parse("2026-07-30T00:00:00Z"), laycan_from_ms: Date.parse("2026-08-05T00:00:00Z"), laycan_to_ms: Date.parse("2026-08-16T00:00:00Z"), tau_d: 2.5 });
  assert.equal(distressed.will_not_wait, true, "the same idle crosses 2τ when distress shortens τ — urgency, not loyalty");
});

/* ── X40.10 — fixability ── */

test("X40.10: at the charterer's idea the motivated ship outranks the near-index modern (the DIXON mechanism)", () => {
  const voyage = { idle_d: 0, ballast_d: 0, laden_d: 8, bunkers_usd: 150_000, port_costs_usd: 50_000, war_risk_usd: 0, basis: ["test"] };
  const order = { qty_mt: 61000, freight_idea_usd_mt: 9 };
  const modern = fixabilityScore({
    dwt: 63500, built_year: 2016, order, constants_mt: 1680, voyage,
    index_tce_usd_day: 17000,
    motivation: { discounts: [], total_usd_day: 0, distress_factor: 1 },
  });
  const motivated = fixabilityScore({
    dwt: 63500, built_year: 2003, order, constants_mt: 1680, voyage,
    index_tce_usd_day: 17000,
    motivation: { discounts: [], total_usd_day: 3800, distress_factor: 0.71 },
  });
  assert.equal(modern.reservation_tce_usd_day, 17000, "2016 at index × 1.0 — no reason to take it");
  assert.equal(motivated.reservation_tce_usd_day, 9460, "age × 0.78 − $3,800 of motivation");
  assert.equal(modern.clears, false);
  assert.equal(motivated.clears, true, "she clears the SAME idea the modern declines");
  assert.ok(motivated.fixability_usd_day > modern.fixability_usd_day, "the desk calls her first");
  assert.equal(Math.round(modern.clearing_freight_usd_mt * 100) / 100, 9.38, "the number each owner needs — the desk's counter-number");
  assert.equal(Math.round(motivated.clearing_freight_usd_mt * 100) / 100, 6.75);
});

test("X40.10: motivation discounts are dated, sourced, capped — and the falling index widens them", () => {
  const m = motivationDiscounts({
    days_stopped_ballast: 9, // above the cap
    destination_text: "FOR ORDERS",
    index_direction: "falling",
    index_tce_usd_day: 17000,
    age_factor: 0.78,
    now: new Date("2026-08-03T00:00:00Z"),
  });
  assert.equal(m.discounts.length, 2);
  assert.equal(m.discounts[0].amount_usd_day, 3500, "400 × 7 (capped) × 1.25 falling");
  assert.equal(m.discounts[1].amount_usd_day, 1250, "FOR ORDERS × 1.25");
  assert.equal(m.total_usd_day, 4750);
  assert.ok(m.discounts.every((d) => d.signal && d.source && d.as_of), "quotable per ship: signal, source, date");
  assert.equal(m.distress_factor, 0.642, "τ shrinks with the reservation — distress is urgency, not loyalty");
  const firm = motivationDiscounts({ days_stopped_ballast: 7, destination_text: "CONSTANTZA", index_direction: "firming", index_tce_usd_day: 17000, age_factor: 1, now: new Date("2026-08-03T00:00:00Z") });
  assert.equal(firm.total_usd_day, 2100, "400 × 7 × 0.75 firming — a named destination is no discount");
});

test("X40.10: intake and age factors — MOLOO never raises what she loads; an unverified age claims no discount", () => {
  assert.equal(intakeFor(63500, { qty_mt: 61000 }, 1680), 61000);
  assert.equal(intakeFor(65000, { qty_mt: 61000, tolerance: 0.1, option_direction: "charterers" }, 1680), 63320, "charterers may ask +10%, capped by dwt − constants");
  assert.equal(intakeFor(65000, { qty_mt: 61000, tolerance: 0.1, option_direction: "owners" }, 1680), 61000, "OWNERS' option never raises intake");
  assert.equal(ageFactor(2016), 1.0);
  assert.equal(ageFactor(2010), 0.9);
  assert.equal(ageFactor(2003), 0.78);
  assert.equal(ageFactor(null), 1.0);
});

/* ── the lane, end to end (real funnel + real routing, injected world) ── */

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

const CLINKER: LaneOrder = {
  qty_mt: 61000, tolerance: null, option_direction: null,
  stowage_factor: 0.55, commodity: "clinker",
  load_port: "BRSSZ", disch_port: "NLRTM",
  laycan_from: "2026-08-05", laycan_to: "2026-08-16",
  freight_idea_usd_mt: 22,
};

const OPEN_PAIR: LaneFleetRow[] = [
  // the DUBAI SUN / VOSCO PROSPER analogs — open in ballast at the load port
  { imo: 9000001, name: "OPEN1", dwt: 63500, built_year: 2012, confidence: 0.8,
    position: { lat: -24.0, lon: -46.3, status: "anchored", draught_m: 7.9, destination_text: "FOR ORDERS", at_load_area: true } },
];

test("the lane, prompt cargo: the open ballast pair ranks FIRST — not twenty-second (the 3 Aug regression)", async () => {
  const fleet: LaneFleetRow[] = [
    ...OPEN_PAIR,
    // laden far away — the 64-false-positives class: timed through discharge,
    // she is OUT at the laycan stage with the reason named, never a candidate
    { imo: 9000002, name: "LADEN-FAR", dwt: 64000, built_year: 2016, confidence: 0.8,
      position: { lat: 36.8, lon: 36.2, status: "underway", draught_m: 12.0, destination_text: "TRISK", eta_utc: "2026-08-04T00:00:00.000Z" } },
    // laden near — discharge at Itaguai (182 nm), free inside the window
    { imo: 9000003, name: "LADEN-NEAR", dwt: 64500, built_year: 2016, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 12.4, destination_text: "BRIGI", eta_utc: "2026-08-04T00:00:00.000Z" } },
    // the Kamsar 320: laden with an unresolvable destination — LOUD, never dropped
    { imo: 9000004, name: "UNRESOLVED", dwt: 63800, built_year: 2010, confidence: 0.8,
      position: { lat: 10.0, lon: -14.0, status: "underway", draught_m: 12.1, destination_text: "NOWHERE PORT" } },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());

  // the band is derived and quotable (X40.9.1)
  assert.equal(r.band.min_dwt, 62300, "61,000 + 1,300 regional constants on EVERY leg (X42.33-a2: the floor asks 'can she lift the minimum AT ALL' — ocean 1,680 rides the laden-leg intake math, never the floor)");
  assert.equal(r.band.regime, "deadweight");

  // the ranking: OPEN1 first, with the mechanism visible
  assert.equal(r.candidates[0].name, "OPEN1", "pure positioning cost had her at 22 — certainty + fixability put her first");
  assert.equal(r.candidates[0].readiness, "open");
  assert.equal(r.candidates[0].well?.prompt_open_advantage, true);
  assert.equal(r.candidates[0].trim, "ballast", "absolute draught: 7.9 m at 63.5k dwt — the 3 Aug flip from 'laden' to 'ballast, open now'");
  assert.equal(r.candidates[0].fixability?.clears, true);
  assert.ok(r.candidates[0].motivation.some((d) => d.signal.includes("FOR ORDERS")), "her openness is a priced signal, dated and sourced");

  // every candidate carries readiness, slack and idle_d (X40.9.6)
  for (const c of r.candidates) {
    assert.ok(c.readiness, `${c.name} readiness`);
    assert.ok(c.slack_d != null, `${c.name} slack`);
    assert.ok(c.idle_d != null, `${c.name} idle_d`);
    assert.ok(c.cost_rank != null, `${c.name} cost rank — X40.5 remains as a column`);
  }

  // the laden-near ship is timed THROUGH discharge (X40.4)
  const near = r.candidates.find((c) => c.name === "LADEN-NEAR")!;
  assert.equal(near.readiness, "discharge_elsewhere_then_ballast");
  assert.equal(near.pending_ops, 3);
  assert.equal(near.free_at, "2026-08-08", "ETA(discharge) + 3 d allowance + 182 nm ballast");
  assert.ok(near.flags.some((f) => f.includes("timed through discharge at BRIGI")));

  // the laden-far ship is dropped AT THE LAYCAN STAGE with the reason — the
  // direct-distance false positive is dead
  const far = r.dropped.find((d) => d.name === "LADEN-FAR");
  assert.ok(far, "timed through discharge she cannot make the window");
  assert.equal(far!.stage, "laycan");

  // the unresolved destination is LOUD — never a silent drop (X40.4)
  assert.equal(r.unresolved.length, 1);
  assert.ok(r.unresolved[0].reason.includes("unresolved_discharge_port"));
  assert.ok(!r.candidates.some((c) => c.name === "UNRESOLVED"), "kept out of the ranking, loudly");

  // the surfaces (X40.7): risk zone + gear TBC ride the list
  assert.equal(r.risk.level, 3);
  assert.ok(r.headlines.some((h) => h.includes("VOYAGE RISK ZONE")));
  assert.ok(r.gear.note.includes("gear TBC"), "grab discharge likely — asked in the first message, never inferred");
  // the day-rate ratio is computed for THIS run (X40.5)
  assert.equal(r.day_rates.ratio, 1.65);
  assert.ok(r.day_rates.basis.includes("test hire"));
  // the config is echoed — calibration, not constants
  assert.equal(r.config.tau_market_d, 4);
});

test("the lane, forward laycan: the SAME open pair sinks below the in-window ship — one model, both answers (X40.9.9)", async () => {
  const fleet: LaneFleetRow[] = [
    ...OPEN_PAIR,
    { imo: 9000003, name: "LADEN-FWD", dwt: 64500, built_year: 2016, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 12.4, destination_text: "BRIGI", eta_utc: "2026-08-20T00:00:00.000Z" } },
  ];
  const forward: LaneOrder = { ...CLINKER, laycan_from: "2026-08-25", laycan_to: "2026-08-30" };
  const r = await runTonnageLane(forward, fleet, testEnv());
  const open = r.candidates.find((c) => c.name === "OPEN1")!;
  assert.equal(open.well?.will_not_wait, true, "idle ~21 d > 2τ — she will not wait");
  assert.equal(open.well?.bridge_or_gone, true, "flagged: her path back is an intermediate fixture");
  assert.equal(r.candidates[0].name, "LADEN-FWD", "the ship whose free_at lands just before opening wins the forward well");
  assert.deepEqual(r.resweep_dates, ["2026-08-20", "2026-08-23"], "the list names its re-sweep dates instead of presenting the stale snapshot as final");
  assert.ok(r.headlines.some((h) => h.includes("forward laycan") && h.includes("T−5")));
});

test("the lane: no freight idea → cost-ranked with the reason; an idea nothing clears is the headline with the counter-numbers", async () => {
  const noIdea = await runTonnageLane({ ...CLINKER, freight_idea_usd_mt: null }, OPEN_PAIR, testEnv());
  assert.ok(noIdea.headlines.some((h) => h.includes("no freight idea")), "fixability needs the charterer's idea — stated");
  assert.equal(noIdea.candidates[0].cost_rank, 1, "the cost column leads when there is no idea");

  const cheap = await runTonnageLane({ ...CLINKER, freight_idea_usd_mt: 5 }, OPEN_PAIR, testEnv());
  const h = cheap.headlines.find((x) => x.includes("NO CANDIDATE CLEARS"));
  assert.ok(h, "a freight idea at which nothing clears is its own headline finding (X40.10a.4)");
  assert.ok(h!.includes("OPEN1 clears at $"), "with the clearing freight for the best ships — the desk's counter-number, computed");
});

test("the lane: a laycan_risk ship is never offered as the SOLE candidate (X40.6 floor rule 1)", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000005, name: "CUTTING-IT", dwt: 64000, built_year: 2014, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 12.3, destination_text: "BRIGI", eta_utc: "2026-08-12T00:00:00.000Z" } },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  const c = r.candidates.find((x) => x.name === "CUTTING-IT");
  assert.ok(c, "flagged, never silently dropped");
  assert.equal(c!.well?.laycan_risk, true, "slack ≈ 1 d < 3 pending ops");
  assert.ok(r.headlines.some((x) => x.includes("never offered as a sole candidate") || x.includes("ONLY candidate is laycan_risk")), "never offered alone");
});

/* ── the X40 bounty round: regressions pinned ── */

test("bounty #2: no laden leg → fixability UNPRICED, loudly — never 'clears' on a zeroed main leg", async () => {
  const noDisch: LaneOrder = { ...CLINKER, disch_port: undefined, freight_idea_usd_mt: 22 };
  const r = await runTonnageLane(noDisch, OPEN_PAIR, testEnv());
  // X42.33(h): with no laden leg there is no breakeven — the rows sit BELOW
  // THE PRICING FOLD (they have free dates), never ranked among the priced
  const row = r.unpriced[0] ?? r.candidates[0];
  assert.ok(row, "the pair is listed — below the fold");
  assert.equal(row.fixability, null, "an implied TCE without the voyage's main leg is fiction");
  assert.ok(row.flags.some((f) => f.includes("no laden leg")), "the reason rides the row");
  assert.ok(r.headlines.some((h) => h.includes("UNPRICED") || h.includes("pricing fold")), "and the headline says it — no 'clears' headline without a laden leg");
});

test("bounty #5: a LADEN ship's blank destination is no openness signal — the discount is trim-gated", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000010, name: "LADEN-BLANK", dwt: 64500, built_year: 2016, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 12.4, destination_text: "", dest_port_code: "BRIGI", eta_utc: "2026-08-04T00:00:00.000Z" } },
    { imo: 9000011, name: "LADEN-FORORDERS", dwt: 64500, built_year: 2016, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 12.4, destination_text: "FOR ORDERS", dest_port_code: "BRIGI", eta_utc: "2026-08-04T00:00:00.000Z" } },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  const blank = r.candidates.find((c) => c.name === "LADEN-BLANK")!;
  assert.equal(blank.motivation.length, 0, "she is laden — her destination is where her cargo goes, blank broadcast or not");
  const fo = r.candidates.find((c) => c.name === "LADEN-FORORDERS")!;
  assert.equal(fo.motivation.length, 1, "an explicit FOR ORDERS on a laden ship is the genuine next-employment advertisement");
  assert.ok(fo.motivation[0].signal.includes("FOR ORDERS"));
});

test("bounty #7 superseded by X40.6b.1: a swept ship with no fix is QUARANTINED — never ranked on the forbidden default", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000012, name: "SWEPT-NO-FIX", dwt: 63800, built_year: 2012, confidence: 0.7, position: null },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  assert.equal(r.candidates.length, 0, "no context to resolve her open position — she is not a candidate on a default");
  assert.equal(r.unresolved.length, 1);
  assert.ok(r.unresolved[0].reason.includes("no context to resolve"), "quarantine, loud (X40.6b.1)");
  // an uncertain-TRIM ship with a fix is quarantined the same way (the MACAW class)
  const r2 = await runTonnageLane(CLINKER, [
    { imo: 9000013, name: "UNCERTAIN", dwt: 60000, built_year: 2010, confidence: 0.8,
      position: { lat: -24.0, lon: -46.3, status: "moored", draught_m: 10.0, destination_text: "" } },
  ], testEnv());
  assert.equal(r2.candidates.length, 0);
  assert.ok(r2.unresolved[0].reason.includes("uncertain trim"), "resolve from context or quarantine — 28 of 95 took the default on 4 Aug");
});

test("bounty #8: a 6-day laycan is the SHOULDER — no forward headline, no re-sweep dates, no bridge flag", async () => {
  const shoulder: LaneOrder = { ...CLINKER, laycan_from: "2026-08-09", laycan_to: "2026-08-16" };
  const r = await runTonnageLane(shoulder, OPEN_PAIR, testEnv());
  assert.equal(r.regime, "shoulder");
  assert.deepEqual(r.resweep_dates, [], "re-sweep dates belong to the forward regime alone");
  assert.ok(!r.headlines.some((h) => h.includes("forward laycan")));
  assert.equal(r.candidates[0].well?.bridge_or_gone, false);
  assert.equal(r.candidates[0].well?.regime, "shoulder");
});

test("bounty #9: a stale heard-open on a prompt cargo is will_not_wait WITHOUT the contradictory certainty claim", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000013, name: "STALE-HEARD", dwt: 63800, built_year: 2012, confidence: 0.8, heard: true,
      position: null, open_port_code: "BRSSZ", open_date: "2026-07-04T00:00:00.000Z", open_date_source: "assumed" },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  const c = r.candidates[0];
  assert.equal(c.well?.will_not_wait, true, "idle ~31 d — she will not wait");
  assert.equal(c.well?.prompt_open_advantage, false, "a ship that will not wait has NO certainty advantage — the desk re-derives from these flags");
});

test("bounty #6: a heard RANGE rides whole — the funnel prices the NEAREST member (X2.6), never the first", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000014, name: "RANGED", dwt: 63800, built_year: 2012, confidence: 0.8, heard: true,
      position: null, open_ports: ["ARBUE", "BRSSZ"], open_position_kind: "range",
      open_date: "2026-08-02T00:00:00.000Z", open_date_source: "sourced" },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  const c = r.candidates[0];
  assert.ok((c.ballast_nm ?? Infinity) < 10, "nearest member is the load port itself — not 987 nm of fabricated ballast");
  assert.ok(c.flags.some((f) => f.includes("range position")), "the X2.6 assumption flag rides");
});

test("bounty #4: one class per row — the dwt-derived class rides the candidate and the be number carries its basis", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000015, name: "BIG", dwt: 65000, built_year: 2018, confidence: 0.8, vessel_class: "kamsarmax",
      position: { lat: -24.0, lon: -46.3, status: "anchored", draught_m: 8.2, destination_text: "FOR ORDERS", at_load_area: true } },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  const c = r.candidates[0];
  assert.equal(c.vessel_class, "kamsarmax", "the class the fixability read is the class the row shows");
  assert.ok(Array.isArray(c.tce_basis), "the cost column's assumptions are carried, auditable");
});

test("verify N2: a resolved destination exempts ANY trim — the blank-broadcast discount needs no destination AND no resolve", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000016, name: "UNKNOWN-TRIM-RESOLVED", dwt: 64500, built_year: 2016, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 10.0, destination_text: "", dest_port_code: "BRIGI", eta_utc: "2026-08-04T00:00:00.000Z" } },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv());
  const c = r.candidates.find((x) => x.name === "UNKNOWN-TRIM-RESOLVED");
  // trim 10.0 m is between the bands — readiness unknown — but the lane knows
  // her destination, and a ship heading somewhere is not advertising openness
  if (c) {
    assert.equal(c.motivation.length, 0, "dest_port_code resolved — no blank-broadcast discount at any trim");
  } else {
    // she may also land unresolved or dropped for timing — either way the
    // discount must never appear on any row in this run
    assert.ok(!r.candidates.some((x) => x.motivation.length > 0), "no blank-broadcast discount anywhere when the destination resolved");
  }
});

/* ── X40.5b / X40.6b (2026-08-04): the CS FORTUNE and MACAW rules ── */

test("X40.5b.3: a GEARED stem's floor is quantity × 1.015 — the ~0%-deadfreight ship is IN (the CS FORTUNE rule)", () => {
  const b = deadweightBand({ qty_mt: 33000, stowage_factor: 1.2, laden_nm: 900, geared: true });
  assert.equal(b.min_dwt, Math.round(33000 * 1.015), "33,495 — not 33,000 + 1,700 = 34,700, which excluded the best hull");
  assert.ok(b.notes.some((n) => n.includes("X40.5b.3")));
  // ungeared keeps the X40.1 constants
  const u = deadweightBand({ qty_mt: 33000, stowage_factor: 1.2, laden_nm: 900 });
  assert.equal(u.min_dwt, 34300, "the additive floor still holds for ungeared stems");
  // and the geared floor composes with MOLOO
  const m = deadweightBand({ qty_mt: 33000, tolerance: 0.1, option_direction: "owners", stowage_factor: 1.2, laden_nm: 900, geared: true });
  assert.equal(m.min_dwt, Math.round(33000 * 0.9 * 1.015), "the option direction and the geared rule compose, never compete");
});

test("X40.5b.2/4: a ballast ship bound Suez NORTHBOUND for a Black Sea load is a re_entrant — looked through, never dropped", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000020, name: "HOMEWARD", dwt: 63800, built_year: 2012, confidence: 0.8,
      position: { lat: 29.9, lon: 32.5, status: "underway", draught_m: 7.6, destination_text: "SUEZ", course_deg: 350 } },
  ];
  const order: LaneOrder = { ...CLINKER, load_port: "UAIZM", disch_port: "TRISK", laycan_from: "2026-08-20", laycan_to: "2026-08-30" };
  const env = testEnv({ basinFor: (c) => (c === "UAIZM" ? "bsea" : c === "TRISK" ? "med" : null) });
  const r = await runTonnageLane(order, fleet, env);
  assert.equal(r.unresolved.length, 0, "a waypoint destination is looked through, never dropped (the CS FORTUNE inversion)");
  const c = r.candidates[0];
  assert.ok(c, "she is a candidate");
  assert.equal(c.re_entrant, true, "coming home empty, hunting the re-entry cargo");
  assert.ok(c.flags.some((f) => f.includes("re_entrant")));
  assert.ok(r.headlines.some((h) => h.includes("re-entrant")));
});

test("X40.5b.2: a LADEN ship with a waypoint destination quarantines — her discharge lies beyond the transit", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9000021, name: "LADEN-CANAL", dwt: 64000, built_year: 2014, confidence: 0.8,
      position: { lat: 29.9, lon: 32.5, status: "underway", draught_m: 12.2, destination_text: "SUEZ", course_deg: 10 } },
  ];
  const r = await runTonnageLane(CLINKER, fleet, testEnv({ basinFor: () => "bsea" }));
  assert.equal(r.candidates.length, 0);
  assert.ok(r.unresolved[0].reason.includes("waypoint"), "the chain ends in quarantine — the next declared dest is not in the data");
});

test("X40.6b.2: gate 2 — a reposition past the cap is never approached, however comfortable gate 1 was (MACAW)", async () => {
  // MACAW shape: moored at Newport ex-Sagunto — a $295k ballast against $676k gross (44%)
  const fleet: LaneFleetRow[] = [
    { imo: 9000022, name: "MACAW", dwt: 63800, built_year: 2010, confidence: 0.8,
      position: { lat: 51.6, lon: -3.0, status: "moored", draught_m: 7.8, destination_text: "", open_port_code: "NLRTM" } },
    { imo: 9000023, name: "NEARBY", dwt: 63800, built_year: 2012, confidence: 0.8,
      position: { lat: -24.0, lon: -46.3, status: "anchored", draught_m: 7.9, destination_text: "FOR ORDERS", at_load_area: true } },
  ];
  // load BRSSZ, so NLRTM→BRSSZ is a long reposition; a LOW idea makes the
  // cap bite ($5/mt → gross $305k, cap $76k) while the laycan is wide enough
  // that she CLEARS gate 1 first — gate 2 must be what stops her
  const cheap: LaneOrder = { ...CLINKER, freight_idea_usd_mt: 5, laycan_from: "2026-08-25", laycan_to: "2026-08-30" };
  const r = await runTonnageLane(cheap, fleet, testEnv());
  const macaw = r.dropped.find((d) => d.name === "MACAW");
  assert.ok(macaw, "dropped at the economics gate");
  assert.equal(macaw!.stage, "economics");
  assert.ok(macaw!.reason.includes("cap"), "the reason names the cap and the share");
  assert.ok(r.candidates.some((c) => c.name === "NEARBY"), "the at-load ship passes both gates");
});

test("X40.6b.3: pre-laycan idle is NEVER a charterer cost on a voyage candidacy — P(gone) only", () => {
  const base = {
    dwt: 63500, built_year: 2016, order: { qty_mt: 61000, freight_idea_usd_mt: 10 }, constants_mt: 1680,
    index_tce_usd_day: 17000, motivation: { discounts: [], total_usd_day: 0, distress_factor: 1 },
  };
  const voyage = { ballast_d: 0, laden_d: 8, bunkers_usd: 150_000, port_costs_usd: 50_000, war_risk_usd: 0, basis: ["t"] };
  const prompt = fixabilityScore({ ...base, voyage: { ...voyage, idle_d: 1 } });
  const stale = fixabilityScore({ ...base, voyage: { ...voyage, idle_d: 21 } });
  assert.equal(prompt.implied_tce_usd_day, stale.implied_tce_usd_day,
    "idle moves NOTHING in the implied TCE on a voyage candidacy — charging it at near-hire is what inverted the 4 Aug ranking");
  // and the TCT shape (charge_idle) keeps it when the charterer's clock runs
  const tct = fixabilityScore({ ...base, voyage: { ...voyage, idle_d: 21 }, charge_idle: true });
  assert.ok(tct.voyage_days > prompt.voyage_days, "delivered-early math still prices it where it belongs");
});
