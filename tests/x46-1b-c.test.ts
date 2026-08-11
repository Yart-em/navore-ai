/**
 * X46.1(b)/(c) — the two thin-board defects named on the live Novo run
 * (RUNVS→TNBIZ 25k wheat, 2026-08-10, HANDOFF "[kimi2] 2026-08-10 late"):
 *
 *  (b) OPEN-POSITION STARVATION. 20,000-hull circle → 273 in-band → 10 through
 *      the time gate → 2 priced, 613 loud-unresolved for "no free date". The
 *      rebuild: a hull with NO draught reading is still timed from what she is
 *      DOING — a declared destination makes her an employed passage (timed
 *      through discharge, the X40.4 mechanics) or, moored/anchored, a hull
 *      discharging NOW (free = now + the allowance); idle-at-rest gets the
 *      X44.4 open-now inference; and every unresolved reason carries a CAUSE
 *      classifying why no free_at was computable, counted in the run notes.
 *      A draught that EXISTS and stays ambiguous keeps its quarantine.
 *
 *  (c) COHORT DOCTRINE ON CAPPED STEMS. The 26,833–29,516 band dropped 10,852
 *      hulls incl. 32–40k part-loaders that must rank as EDGE behind the
 *      widen-ask. The X44.12a split now applies to moloo-capped stems, not
 *      only open-ceiling clauses: the band derives a part-loader ceiling
 *      (max-declarable × 1.6 — the cargo spec's "absurdly large" boundary),
 *      over-band hulls up to it survive spec and rank as the edge cohort,
 *      and only beyond it does the size drop stand.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deadweightBand } from "../lib/engine/matching/x40";
import { runTonnageLane, type LaneOrder, type LaneFleetRow, type LaneEnv } from "../lib/engine/matching/x40-lane";
import { routeBetween, type PortRef } from "../lib/engine/routing";

const NOW = "2026-08-03T00:00:00.000Z";
const runSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");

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
    riskZone: () => ({ level: 0, note: "test: no risk zone" }),
    ...over,
  };
}

const ORDER: LaneOrder = {
  qty_mt: 61000, tolerance: null, option_direction: null,
  stowage_factor: 0.55, commodity: "clinker",
  load_port: "BRSSZ", disch_port: "NLRTM",
  laycan_from: "2026-08-05", laycan_to: "2026-08-16",
  freight_idea_usd_mt: 22,
};

/* ───────────────────────────── X46.1(b) ───────────────────────────── */

test("X46.1(b): a laden hull with destination + vendor ETA leaves with a free_at — timed through discharge", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9600001, name: "LADEN-ETA", dwt: 64500, built_year: 2016, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 12.4, destination_text: "BRIGI", eta_utc: "2026-08-04T00:00:00.000Z" } },
  ];
  const r = await runTonnageLane(ORDER, fleet, testEnv());
  const c = r.candidates.find((x) => x.name === "LADEN-ETA");
  assert.ok(c, `she is a candidate; unresolved: ${r.unresolved.map((u) => u.reason).join(" | ")}`);
  assert.equal(c!.readiness, "discharge_elsewhere_then_ballast");
  // ETA 08-04 + 3 d allowance = 08-07, then 182 nm ballast + 1 d buffer ≈ 1.6 d → 08-08
  assert.equal(c!.free_at, "2026-08-08", "free = ETA(discharge) + allowance + ballast — the X40.4 mechanics");
  assert.ok(c!.flags.some((f) => f.includes("timed through discharge at BRIGI")), "the timing basis rides the row");
});

test("X46.1(b): a MOORED hull with a destination and NO draught is discharging-now — free after the allowance", async () => {
  // The 613-hull pile's core shape: a fix, a destination, no draught field.
  // Before this rebuild she quarantined as "uncertain trim (draught absent)".
  const fleet: LaneFleetRow[] = [
    { imo: 9600002, name: "MOORED-DEST", dwt: 64000, built_year: 2012, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "moored", destination_text: "BRIGI" } },
  ];
  const r = await runTonnageLane(ORDER, fleet, testEnv());
  const c = r.candidates.find((x) => x.name === "MOORED-DEST");
  assert.ok(c, `discharging-now keeps her on the board; unresolved: ${r.unresolved.map((u) => u.reason).join(" | ")}`);
  assert.equal(c!.trim, "unknown", "the trim doubt STAYS on the row — the read is behavioural, never a trim claim");
  assert.equal(c!.readiness, "discharge_elsewhere_then_ballast");
  // free = now 08-03 + 3 d allowance = 08-06 at her fix, then ≈182 nm ballast + 1 d buffer ≈ 1.6 d → 08-07
  assert.equal(c!.free_at, "2026-08-07", "now + discharge allowance, then the ballast leg from her fix");
  assert.ok(c!.flags.some((f) => /moored-context resolution \(X46\.1b\)/.test(f) && /DISCHARGING NOW/.test(f)),
    `the moored-context read is named on the row; flags: ${c!.flags.join(" | ")}`);
});

test("X46.1(b): an anchored hull with NO draught and nothing declared gets the X44.4 open-now inference", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9600003, name: "IDLE-ANCHORED", dwt: 63800, built_year: 2011, confidence: 0.8,
      position: { lat: -24.0, lon: -46.3, status: "anchored", destination_text: "" } },
  ];
  const r = await runTonnageLane(ORDER, fleet, testEnv());
  const c = r.candidates.find((x) => x.name === "IDLE-ANCHORED");
  assert.ok(c, `idle-at-rest is dated, not quarantined; unresolved: ${r.unresolved.map((u) => u.reason).join(" | ")}`);
  assert.ok(c!.free_at != null, "she leaves with a free date");
  assert.equal(c!.free_at_inferred, true, "the date is flagged as an INFERENCE, never quoted as a declared open");
  assert.ok(c!.flags.some((f) => f.includes("open date INFERRED from idle state")), "the X44.4 inference fires in the lane path");
  assert.ok(c!.flags.some((f) => /idle at rest \(anchored\) with NO draught reading/.test(f)), "and the draught-absent read is named");
});

test("X46.1(b): underway with a destination and NO draught is an EMPLOYED PASSAGE — timed through discharge", async () => {
  const fleet: LaneFleetRow[] = [
    { imo: 9600004, name: "PASSAGE-NO-DRAUGHT", dwt: 64500, built_year: 2016, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", destination_text: "BRIGI", eta_utc: "2026-08-04T00:00:00.000Z" } },
  ];
  const r = await runTonnageLane(ORDER, fleet, testEnv());
  const c = r.candidates.find((x) => x.name === "PASSAGE-NO-DRAUGHT");
  assert.ok(c, `destination + ETA times her even without a draught; unresolved: ${r.unresolved.map((u) => u.reason).join(" | ")}`);
  assert.equal(c!.trim, "unknown", "no trim claim without a reading");
  assert.equal(c!.free_at, "2026-08-08", "same X40.4 mechanics as a draught-read laden hull");
  assert.ok(c!.flags.some((f) => /EMPLOYED PASSAGE \(X46\.1b\)/.test(f)), "the read is named on the row");
});

test("X46.1(b): a draught that EXISTS and stays ambiguous keeps its quarantine (X40.6b.1 stands)", async () => {
  // The rebuild times the draught-ABSENT; it must not loosen the dead-zone
  // quarantine — a real reading that supports several stories is a different fact.
  const fleet: LaneFleetRow[] = [
    { imo: 9600005, name: "DEAD-ZONE", dwt: 60000, built_year: 2010, confidence: 0.8,
      position: { lat: -24.0, lon: -46.3, status: "moored", draught_m: 10.0, destination_text: "" } },
  ];
  const r = await runTonnageLane(ORDER, fleet, testEnv());
  assert.equal(r.candidates.length, 0);
  assert.equal(r.unresolved[0].cause, "trim_unresolvable");
  assert.ok(r.unresolved[0].reason.includes("uncertain trim"), "the existing quarantine text is untouched");
});

test("X46.1(b): every unresolved reason carries its CAUSE, and the run notes count the pile by cause", async () => {
  const fleet: LaneFleetRow[] = [
    // no position at all, nothing heard
    { imo: 9600006, name: "NO-FIX", dwt: 63800, built_year: 2012, confidence: 0.7, position: null },
    // a position, but underway, no draught, no destination — genuinely untimeable
    { imo: 9600007, name: "DRIFTING", dwt: 63800, built_year: 2012, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", destination_text: "" } },
    // laden (draught-read) with a destination that resolves nowhere
    { imo: 9600008, name: "LADEN-NOWHERE", dwt: 63800, built_year: 2010, confidence: 0.8,
      position: { lat: 10.0, lon: -14.0, status: "underway", draught_m: 12.1, destination_text: "NOWHERE PORT" } },
  ];
  const r = await runTonnageLane(ORDER, fleet, testEnv());
  assert.equal(r.candidates.length, 0, "none of the three can honestly be timed");
  const causeOf = (name: string) => r.unresolved.find((u) => u.name === name)?.cause;
  assert.equal(causeOf("NO-FIX"), "no_position");
  assert.equal(causeOf("DRIFTING"), "no_destination_not_idle");
  assert.equal(causeOf("LADEN-NOWHERE"), "discharge_port_unresolved");
  for (const u of r.unresolved) assert.ok(u.reason.length > 20, `${u.name}: the reason names WHY`);
  const h = r.headlines.find((x) => x.includes("free_at coverage (X46.1b)"));
  assert.ok(h, "the coverage tally rides the run notes");
  assert.ok(h!.includes("3 loud-unresolved"), "the pile is counted");
  assert.ok(h!.includes("no position"), h!);
  assert.ok(h!.includes("no destination and not idle"), h!);
  assert.ok(h!.includes("discharge port unresolved"), h!);
});

/* ───────────────────────────── X46.1(c) ───────────────────────────── */

test("X46.1(c): the band derives a PART-LOADER ceiling on capped stems — never on open ceilings", () => {
  const moloo = deadweightBand({ qty_mt: 25000, tolerance: 0.1, option_direction: "owners", stowage_factor: 0.55, laden_nm: 800 });
  assert.equal(moloo.min_dwt, 22500 + 1300, "min-declarable + regional constants (X42.33-a2)");
  assert.equal(moloo.max_dwt, Math.round(25000 * 1.1 * 1.11), "the cohort cap anchors to the TOP of the tolerance");
  assert.equal(moloo.part_loader_max_dwt, Math.round(25000 * 1.1 * 1.6), "27,500 × 1.6 = 44,000 — the admission ceiling");
  assert.ok(moloo.notes.some((n) => /part-loader ceiling 44,000/.test(n) && /X46\.1c/.test(n)), "the ceiling is quotable from the notes");

  const fixed = deadweightBand({ qty_mt: 25000, stowage_factor: 0.55, laden_nm: 800 });
  assert.equal(fixed.max_dwt, Math.round(25000 * 1.10), "the fixed-stem cohort cap is unchanged");
  assert.equal(fixed.part_loader_max_dwt, 40000, "25,000 × 1.6");

  const open = deadweightBand({ qty_mt: 25000, stowage_factor: 0.55, laden_nm: 800, open_ceiling: true });
  assert.equal(open.part_loader_max_dwt, null, "an open ceiling admits everything already — no second ceiling");
  assert.equal(open.max_dwt, 400000);
});

test("X46.1(c): a 32–40k hull on a 25k±10% MOLOO stem ranks in the EDGE cohort behind the widen-ask — never dropped", async () => {
  const moloo: LaneOrder = {
    qty_mt: 25000, tolerance: 0.1, option_direction: "owners",
    stowage_factor: 0.55, commodity: "grain",
    load_port: "BRSSZ", disch_port: "NLRTM",
    laycan_from: "2026-08-05", laycan_to: "2026-08-16",
    freight_idea_usd_mt: 22,
  };
  const at = (draught: number) => ({ lat: -24.0, lon: -46.3, status: "anchored", draught_m: draught, destination_text: "FOR ORDERS", at_load_area: true });
  const fleet: LaneFleetRow[] = [
    { imo: 9600010, name: "FIT-28K", dwt: 28000, built_year: 2012, confidence: 0.8, position: at(6.8) },
    { imo: 9600011, name: "EDGE-35K", dwt: 35000, built_year: 2012, confidence: 0.8, position: at(7.9) },
    { imo: 9600012, name: "EDGE-40K", dwt: 39500, built_year: 2012, confidence: 0.8, position: at(8.2) },
    { imo: 9600013, name: "GIANT-50K", dwt: 50000, built_year: 2012, confidence: 0.8, position: at(8.8) },
  ];
  const r = await runTonnageLane(moloo, fleet, testEnv());
  assert.equal(r.band.max_dwt, Math.round(25000 * 1.1 * 1.11), "the cohort cap: 30,525");
  assert.equal(r.band.part_loader_max_dwt, 44000, "the admission ceiling: 44,000");

  const fit = r.candidates.find((c) => c.name === "FIT-28K");
  const e35 = r.candidates.find((c) => c.name === "EDGE-35K");
  const e40 = r.candidates.find((c) => c.name === "EDGE-40K");
  assert.ok(fit && e35 && e40,
    `all three part-fit hulls are candidates; dropped: ${r.dropped.map((d) => `${d.name}@${d.stage}: ${d.reason}`).join(" | ")}`);
  assert.equal(fit!.cohort, "normal", "28,000 dwt against a 27,500 max-declarable parcel is the NORMAL case");
  assert.equal(e35!.cohort, "edge", "35,000 dwt part-loads the stem — EDGE, exactly the Novo run's dropped class");
  assert.equal(e40!.cohort, "edge");
  assert.ok(!r.dropped.some((d) => d.name === "EDGE-35K" || d.name === "EDGE-40K"), "the cap drops them never");
  const names = r.candidates.map((c) => c.name);
  assert.ok(names.indexOf("FIT-28K") < names.indexOf("EDGE-35K") && names.indexOf("FIT-28K") < names.indexOf("EDGE-40K"),
    "the normal cohort fronts the board regardless of breakeven order");

  const h = r.headlines.find((x) => x.includes("COHORT SPLIT"));
  assert.ok(h && h.includes('say "widen"'), "the widen-ask is explicit");
  assert.ok(h!.includes("charterer widens") && h.includes("part cargo") && h.includes("X46.1c"),
    `on a capped stem the ask names the charterer-widens / part-cargo gate; got: ${h}`);

  // beyond the part-loader ceiling the size drop stands, named
  const giant = r.dropped.find((d) => d.name === "GIANT-50K");
  assert.ok(giant, "50,000 dwt cannot plausibly part-load a 27,500 parcel");
  assert.equal(giant!.stage, "spec");
  assert.ok(giant!.reason.includes("above maximum 44000"), `the drop names the ceiling, not the cohort cap; got: ${giant!.reason}`);
});

test("X46.1(c): S3 in lane-run admits the edge cohort and counts it — source pins", () => {
  assert.ok(/const edgeCeiling = band\.part_loader_max_dwt \?\? band\.max_dwt;/.test(runSrc),
    "the pool filter reads the part-loader ceiling, not the bare cohort cap");
  assert.ok(/KEPT as the EDGE cohort behind the widen-ask \(X46\.1c/.test(runSrc),
    "the admission is counted and named in the run notes, never silent");
  assert.ok(runSrc.includes("part_loader_max_dwt: band.part_loader_max_dwt"),
    "the ceiling persists with the run's band record");
});
