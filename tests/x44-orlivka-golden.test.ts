/**
 * The Orlivka order as a GOLDEN CASE, run through the lane in isolation.
 *
 * The live run cannot finish inside the platform's 300 s ceiling, so this pins
 * the thing the live run was meant to prove: that with the laden leg supplied
 * (as lane-run supplies it) the real cargo produces PRICED candidates, and
 * that without it every one of them is unpriced — the exact failure the three
 * live desk orders showed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { routeBetween, type PortRef } from "../lib/engine/routing";
import { runTonnageLane, type LaneEnv, type LaneFleetRow, type LaneOrder } from "../lib/engine/matching/x40-lane";

const NOW = "2026-08-09T12:00:00.000Z";

/** UAORL→SYLTK, the leg lane-run resolves by coordinate-snap. */
const ORLIVKA_LADEN_NM = routeBetween(
  { lat: 45.30, lon: 28.48, code: "UAORL" } as PortRef,
  { lat: 35.5167, lon: 35.7833, code: "SYLTK" } as PortRef,
).distance_nm;

function env(): LaneEnv {
  return {
    now: new Date(NOW),
    // the bare-code router, exactly as production has it — UAORL is NOT in the
    // artifact, so this throws, which is the whole point
    routeNm: (a, b) => routeBetween(a as PortRef, b as PortRef).distance_nm,
    resolvePort: () => null,
    classHire: () => ({ hire_usd_day: 6500, basis: "coaster test hire" }),
    bunkerPrice: () => ({ usd: 620, basis: "test bunker" }),
    indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 6000, basis: "test index" }),
    warRisk: () => ({ usd: 0, basis: "test: no war risk" }),
    portCosts: () => ({ usd: 30000, basis: "test ports" }),
    riskZone: () => ({ level: 3, note: "Syria discharge is a rated risk zone" }),
  };
}

/** the real order: min 6,300 upto FCC, wheat, 7 m max sailing draft */
function order(over: Partial<LaneOrder> = {}): LaneOrder {
  return {
    qty_mt: 6300, tolerance: null, option_direction: "charterers",
    stowage_factor: 47, commodity: "bulk wheat",
    load_port: "UAORL", disch_port: "SYLTK",
    load_coords: { lat: 45.30, lon: 28.48 },
    disch_coords: { lat: 35.5167, lon: 35.7833 },
    laycan_from: "2026-08-16", laycan_to: "2026-08-18",
    freight_idea_usd_mt: 31, // the market-implied idea the live run derived
    ...over,
  };
}

/** coasters sitting in the Marmara / Black Sea in ballast, no open port code */
const FLEET: LaneFleetRow[] = [
  { imo: 9100001, name: "ASTROL 2", dwt: 7000, built_year: 2009, confidence: 0.8, draft_m: 7.7,
    position: { lat: 40.97, lon: 27.97, status: "anchored", draught_m: 4.2, destination_text: "" } },
  { imo: 9100002, name: "VOLGA", dwt: 8010, built_year: 2005, confidence: 0.8, draft_m: 5.5,
    position: { lat: 41.20, lon: 29.10, status: "anchored", draught_m: 3.6, destination_text: "FOR ORDERS" } },
];

test("GOLDEN: with the caller's laden leg, the Orlivka cargo produces PRICED candidates", async () => {
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }), FLEET, env());
  assert.ok(!r.headlines.some((h) => h.includes("the laden leg is absent")),
    `no unpriced-leg headline; got: ${r.headlines.join(" | ")}`);
  const priced = r.candidates.filter((c) => c.fixability != null);
  assert.ok(priced.length > 0,
    `at least one candidate must price. candidates=${r.candidates.length} unresolved=${r.unresolved.length}\n` +
    `band=${r.band.min_dwt}-${r.band.max_dwt}\n` +
    r.unresolved.map((u) => `  UNRESOLVED ${u.name}: ${u.reason}`).join("\n") + "\n" +
    r.dropped.map((d) => `  DROPPED ${d.name} @${d.stage}: ${d.reason}`).join("\n") + "\n" +
    r.unpriced.map((u) => `  UNPRICED ${u.name}`).join("\n"));
  for (const c of priced) {
    assert.ok(c.be_freight_usd_mt != null || c.clearing_freight_usd_mt != null,
      `${c.name} priced but carries neither a breakeven nor a clearing freight`);
  }
});

test("GOLDEN: WITHOUT the caller's leg the same cargo is entirely unpriced — the live failure, reproduced", async () => {
  const r = await runTonnageLane(order(), FLEET, env()); // no laden_nm: x40-lane must route it, and cannot
  assert.ok(r.headlines.some((h) => h.includes("the laden leg is absent or unresolvable")),
    "the bare-code route fails on gazetteer-only ports and the board says so");
  assert.equal(r.candidates.filter((c) => c.fixability != null).length, 0,
    "nothing prices without a laden leg — which is exactly what all three live orders showed");
});

test("GOLDEN: the band is floor-only and coaster-constant — the FCC clause is not a ceiling", async () => {
  // lane-run resolves the class from the cargo spec and sends its constants and
  // the open ceiling with the order; the lane must USE them rather than
  // re-derive supramax's from the stem alone.
  const withSpec = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    FLEET, env(),
  );
  // 6,300 + supramax's 1,300 puts the floor at 7,600 and excludes a 7,000 dwt
  // coaster outright; that arithmetic is what cut 146 in-circle hulls to 11.
  assert.ok(withSpec.band.min_dwt < 7600,
    `floor ${withSpec.band.min_dwt} must not carry supramax constants on a coaster stem`);
  assert.ok(withSpec.band.max_dwt > 100_000,
    `an FCC clause leaves the ceiling OPEN; got cap ${withSpec.band.max_dwt}`);

  // and without them the old, wrong band is still what you get — proving the
  // inputs are what carry the spec, not a coincidence
  const withoutSpec = await runTonnageLane(order({ laden_nm: ORLIVKA_LADEN_NM }), FLEET, env());
  assert.equal(withoutSpec.band.min_dwt, 7600, "the stem-only derivation is unchanged");
});

/* ───────── the draft gate may not admit on ignorance ───────── */

test("GOLDEN: unknown draft is PRICED on the class curve — never held, never silently passed", async () => {
  // Doctrine (Artem, 2026-08-09): draft is an economics input, not a
  // disqualifier. The previous revision held 640 of 676 in-circle hulls for
  // want of statics; the revision before that passed them unexamined. Both
  // wrong: the class curve supplies an expected mark, the flag says ASSUMED,
  // and the ranking decides.
  const unsized: LaneFleetRow[] = [
    { imo: 9100003, name: "NO STATICS", dwt: 28000, built_year: 2012, confidence: 0.8,
      position: { lat: 44.34, lon: 28.68, status: "anchored", draught_m: 5.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    unsized,
    { ...env(), portMaxDraftFor: (code) => (code === "UAORL" ? 7 : null) },
  );
  const c = r.candidates.find((x) => x.name === "NO STATICS");
  assert.ok(c, "she reaches the board — priced, not held");
  assert.ok(c!.flags.some((f) => /class curve.*ASSUMED/.test(f)),
    "the assumption is on the row, loudly");
});

test("GOLDEN: with NO draft limit anywhere, an unknown draft decides nothing", async () => {
  // The inverse must stay true, or every deep-water cargo loses its board.
  const unsized: LaneFleetRow[] = [
    { imo: 9100004, name: "DEEPWATER OK", dwt: 28000, built_year: 2012, confidence: 0.8,
      position: { lat: 44.34, lon: 28.68, status: "anchored", draught_m: 5.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    unsized,
    { ...env(), portMaxDraftFor: () => null },
  );
  assert.ok(!r.unresolved.some((u) => /summer draft is UNKNOWN/.test(u.reason)),
    "no curated maximum at either end means the gate holds nobody");
});

test("GOLDEN: corrupt statics are RE-PRICED on the class curve — the MOONBOW case", async () => {
  // MOONBOW, 35,106 dwt on a vendor-reported 6.3 m mark (curve expects
  // ≈10.7 m). A false SHALLOW mark once passed her unexamined; a false mark
  // must not hold her out either — she is real, only her record is broken.
  // She prices on the curve's mark, flagged, and ranks on her (worse) $/mt.
  const suspect: LaneFleetRow[] = [
    { imo: 9558737, name: "MOONBOW", dwt: 35106, built_year: 2009, confidence: 0.8, draft_m: 6.3,
      position: { lat: 44.34, lon: 28.68, status: "anchored", draught_m: 5.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    suspect,
    { ...env(), portMaxDraftFor: (code) => (code === "UAORL" ? 7 : null) },
  );
  const c = r.candidates.find((x) => x.name === "MOONBOW");
  assert.ok(c, "a real ship with a broken record is priced, not held");
  assert.ok(c!.flags.some((f) => /NOT a plausible pair/.test(f) && /class curve/.test(f)),
    "the corrupt record and the substitution are both named on the row");
});

test("GOLDEN: a 20,000-tonner part-loading to 7 m is a CANDIDATE — ranked on economics, not excluded", async () => {
  // Artem's example verbatim: even 20,000 dwt can come and load in half at
  // exactly 7 m. She lifts less, her $/mt is worse, the ranking handles it.
  const big: LaneFleetRow[] = [
    { imo: 9100005, name: "PART LOADER", dwt: 20000, built_year: 2010, confidence: 0.8, draft_m: 9.2,
      position: { lat: 44.34, lon: 28.68, status: "anchored", draught_m: 5.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    big,
    { ...env(), portMaxDraftFor: (code) => (code === "UAORL" ? 7 : null) },
  );
  const c = r.candidates.find((x) => x.name === "PART LOADER");
  assert.ok(c, "deep-marked tonnage is IN — no ceiling, no marks disqualification");
  assert.ok(c!.flags.some((f) => /PERFORMS at reduced intake|volume binds/.test(f)),
    "the row says how she performs, and her deadfreight rides her economics");
});

test("GOLDEN: the cubic direction — a wheat-full ship SAILS ABOVE her marks, and the row says so", async () => {
  // SF 47 cft ≈ 1.33 m³/mt vs ≈1.24 m³/dwt stowage: holds fill at ~93% of
  // deadweight, so the full ship draws LESS than her marks. KAUNAS-shaped
  // coaster: 7,664 dwt on 6.4 m marks — grain-full she sails ≈6.2 m.
  const coaster: LaneFleetRow[] = [
    { imo: 8311924, name: "KAUNAS", dwt: 7664, built_year: 1989, confidence: 0.8, draft_m: 6.4,
      vessel_class: "coaster",
      position: { lat: 43.2, lon: 27.9, status: "anchored", draught_m: 4.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    coaster,
    { ...env(), portMaxDraftFor: (code) => (code === "UAORL" ? 7 : null) },
  );
  const c = r.candidates.find((x) => x.name === "KAUNAS");
  assert.ok(c, "she is a candidate");
  assert.ok(c!.flags.some((f) => /volume binds before the water/.test(f) && /SAILS at/.test(f)),
    `the cubic-full sailing draft is on the row; flags were: ${c!.flags.join(" | ")}`);
});

test("GOLDEN: a plausible deep-marked hull still PASSES on intake — X44.2 is not repealed", async () => {
  // BLUE SHARK, 27,362 dwt on a real 10 m mark: at 7 m she lifts ~19,000 mt,
  // far above the 6,300 minimum. Deeper marks are NOT a disqualification, and
  // tightening the unknown/corrupt cases must not quietly change that.
  const deep: LaneFleetRow[] = [
    { imo: 9128142, name: "BLUE SHARK", dwt: 27362, built_year: 1997, confidence: 0.8, draft_m: 10,
      position: { lat: 44.34, lon: 28.68, status: "anchored", draught_m: 5.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    deep,
    { ...env(), portMaxDraftFor: (code) => (code === "UAORL" ? 7 : null) },
  );
  assert.ok(!r.unresolved.some((u) => u.name === "BLUE SHARK" && /held/.test(u.reason)),
    "a measurable hull is judged on her intake, not held");
});

/* ───────── a class name IS a deadweight band ───────── */

test("a class-only order derives its band from the class — never refused for a missing stem", async () => {
  // Live order 84bb84d7: "panamax from argentina upriver to venezuela wheat,
  // laycan 1-10 sept" — no stem, no dwt figures, vessel_class panamax. The
  // lane refused it ("no stem quantity and no dwt_min") with the answer
  // sitting in the class name. Brokers name classes more often than numbers.
  const { classDwtWindow } = await import("../lib/engine/matching/cargo-spec");
  const w = classDwtWindow("panamax");
  assert.ok(w, "panamax resolves");
  assert.equal(w!.min_dwt, 65_000);
  assert.equal(w!.max_dwt, 100_000);
  assert.equal(classDwtWindow("kamsarmax")!.cls, "panamax_kamsarmax", "aliases ride classByName");
  assert.equal(classDwtWindow("nonsense"), null, "an unknown class stays a refusal — never a guess");
  // and the window is the INVERSE of classFor's boundaries — one source of truth
  const { classFor } = await import("../lib/engine/matching/cargo-spec");
  assert.equal(classFor(w!.min_dwt).cls, "panamax_kamsarmax", "floor sits inside the class");
  assert.equal(classFor(w!.max_dwt - 1).cls, "panamax_kamsarmax", "cap sits inside the class");
});

/* ───────── X44.12a — the cohort split: normal fronts, edge asks ───────── */

test("GOLDEN: the parcel-fit coaster LEADS and the part-loader sits BEHIND the ask (Artem's cohort doctrine)", async () => {
  // "A handy in the river is an edge case. The system should rely on more
  // normal cases and ask the user after the normal set if he wants to widen."
  const fleet: LaneFleetRow[] = [
    { imo: 8311924, name: "KAUNAS", dwt: 7664, built_year: 1989, confidence: 0.8, draft_m: 6.4,
      position: { lat: 43.2, lon: 27.9, status: "anchored", draught_m: 4.0, destination_text: "" } },
    { imo: 9100005, name: "PART LOADER", dwt: 28000, built_year: 2010, confidence: 0.8, draft_m: 10.0,
      position: { lat: 44.34, lon: 28.68, status: "anchored", draught_m: 5.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    fleet,
    { ...env(), portMaxDraftFor: (code) => (code === "UAORL" ? 7 : null) },
  );
  const names = r.candidates.map((c) => c.name);
  const kaunas = r.candidates.find((c) => c.name === "KAUNAS")!;
  const part = r.candidates.find((c) => c.name === "PART LOADER")!;
  assert.equal(kaunas.cohort, "normal", "a coaster whose deadweight fits the parcel is the NORMAL case");
  assert.equal(part.cohort, "edge", "28,000 dwt lifting 6,300 at 7 m is a PART-LOADER — edge");
  assert.ok(names.indexOf("KAUNAS") < names.indexOf("PART LOADER"),
    "the normal cohort fronts the board regardless of breakeven order");
  assert.ok(r.headlines.some((h) => h.includes("COHORT SPLIT") && h.includes('say "widen"')),
    "the widen-ask is explicit — the desk chooses to work the edge, never has it blended in");
});

test("GOLDEN: an all-edge board says the NORMAL cohort is empty — an instrument smell, not a market fact", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9100005, name: "PART LOADER", dwt: 28000, built_year: 2010, confidence: 0.8, draft_m: 10.0,
      position: { lat: 44.34, lon: 28.68, status: "anchored", draught_m: 5.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    fleet,
    { ...env(), portMaxDraftFor: (code) => (code === "UAORL" ? 7 : null) },
  );
  assert.ok(r.headlines.some((h) => h.includes("NORMAL cohort is EMPTY") && h.includes("suspect statics/coverage")),
    "an empty normal cohort names the instrument suspicion — the Orlivka board's exact failure");
});
