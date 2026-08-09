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

test("GOLDEN: a draft-limited cargo HOLDS a hull whose draft is unknown", async () => {
  // The live Orlivka board: 33 of 36 candidates carried "the port draft gate
  // did NOT run", 33 of 36 were over 15,000 dwt (up to 46,000) on a cargo
  // limited to 7 m at the berth. They were on the board BECAUSE they had not
  // been checked — the gate flagged the miss and passed them through.
  const unsized: LaneFleetRow[] = [
    { imo: 9100003, name: "NO STATICS", dwt: 28000, built_year: 2012, confidence: 0.8,
      position: { lat: 44.34, lon: 28.68, status: "anchored", draught_m: 5.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    unsized,
    { ...env(), portMaxDraftFor: (code) => (code === "UAORL" ? 7 : null) },
  );
  assert.equal(r.candidates.filter((c) => c.name === "NO STATICS").length, 0,
    "an unchecked hull must not reach the ranked board");
  const held = r.unresolved.find((u) => u.name === "NO STATICS");
  assert.ok(held, "she is HELD, and visible — never silently dropped");
  assert.match(held!.reason, /summer draft is UNKNOWN/);
  assert.match(held!.reason, /UAORL allows 7 m/, "the reason names the limit that decided it");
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

test("GOLDEN: corrupt statics are HELD, not passed — the MOONBOW case", async () => {
  // Live vendor payload: MOONBOW, 35,106 dwt, draught_max 6.3 m. The power law
  // expects ~10.7 m, so draftPlausible marks the pair suspect — and the gate
  // used to flag "neither passed nor failed" and fall through to PASSED,
  // putting her on a 7 m river cargo on the strength of numbers we had just
  // declared untrustworthy.
  const suspect: LaneFleetRow[] = [
    { imo: 9558737, name: "MOONBOW", dwt: 35106, built_year: 2009, confidence: 0.8, draft_m: 6.3,
      position: { lat: 44.34, lon: 28.68, status: "anchored", draught_m: 5.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(
    order({ laden_nm: ORLIVKA_LADEN_NM, constants_mt: 200, open_ceiling: true }),
    suspect,
    { ...env(), portMaxDraftFor: (code) => (code === "UAORL" ? 7 : null) },
  );
  assert.equal(r.candidates.filter((c) => c.name === "MOONBOW").length, 0,
    "a hull with implausible statics must not reach the ranked board");
  const held = r.unresolved.find((u) => u.name === "MOONBOW");
  assert.ok(held, "she is held and visible");
  assert.match(held!.reason, /NOT a plausible pair/);
  assert.match(held!.reason, /35,106 dwt on 6\.3 m marks/, "the reason shows the arithmetic that condemned it");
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
