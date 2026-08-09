/**
 * X44.1–X44.3 — the cargo spec: constants that scale, an open ceiling, intake
 * at the allowed draft, and the laycan basis detour test. Every case here is
 * anchored to the live 2026-08-09 Orlivka run that exposed the defect.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classFor, classByName, readQuantity, intakeAtDraft, draftPlausible,
  detourTest, buildCargoSpec, sfToM3mt, specServiceSpeedKn, CLASS_CONSTANTS,
} from "../lib/engine/matching/cargo-spec";

test("X44.1: constants scale with the ship — a coaster does not carry a supramax's bunkers", () => {
  assert.equal(classFor(8_100).cls, "coaster");
  assert.equal(classFor(8_100).constants_mt, 200, "the live defect: 1,680 t went onto an 8,100 dwt hull");
  assert.equal(classFor(25_000).cls, "handysize");
  assert.equal(classFor(56_000).cls, "handymax_supramax");
  assert.equal(classFor(76_000).cls, "panamax_kamsarmax");
  assert.equal(classFor(180_000).cls, "capesize");
  // the supramax figure still exists — it is simply no longer applied to everyone
  assert.equal(CLASS_CONSTANTS.find((c) => c.cls === "handymax_supramax")!.constants_mt, 1_300);
  assert.equal(classByName("panamax")!.cls, "panamax_kamsarmax");
  assert.equal(classByName("sea-river")!.cls, "coaster");
  assert.equal(classByName("nonsense"), null, "an unknown class name is null, never a guessed default");
});

test("X44.1: 'min X upto FCC in OO' is a FLOOR WITH AN OPEN CEILING", () => {
  const fcc = readQuantity({
    qty_mt: 6_300,
    terms_text: "Min 6300 upto FCC in OO of bulk wheat, sf abt 46-48 wog",
  });
  assert.equal(fcc.regime, "floor_open_ceiling");
  assert.equal(fcc.min_mt, 6_300);
  assert.equal(fcc.max_mt, null, "NO upper cap — this is the clause that was throwing the market away");
  assert.match(fcc.basis, /OPEN ceiling/);

  // the contrast: a real fixed stem still caps
  const fixed = readQuantity({ qty_mt: 6_300, terms_text: "6300 mt bulk wheat" });
  assert.equal(fixed.regime, "fixed_stem");
  assert.equal(fixed.max_mt, 6_300);

  // and a stated tolerance behaves as before
  const tol = readQuantity({ qty_mt: 25_000, tolerance: 0.1, terms_text: "25000 mt 10 pct moloo" });
  assert.equal(tol.regime, "tolerance");
  assert.equal(tol.min_mt, 22_500);
  assert.equal(tol.max_mt, 27_500);
});

test("X44.2: a ship with deeper marks LOADS SHALLOWER — she is not excluded", () => {
  // OPTIMAX I from the live run: 7,846 dwt on 7.80 m marks, excluded by the
  // old gate as "cannot load here" at a 7 m river. She can — she lifts less.
  const r = intakeAtDraft({ dwt: 7_846, summer_draft_m: 7.8, allowed_draft_m: 7.0 });
  assert.ok(r.intake_mt != null && r.intake_mt > 6_300,
    `she lifts ${r.intake_mt} mt at 7 m — above the 6,300 minimum, so she PERFORMS the cargo`);
  assert.match(r.basis, /linear-immersion approximation, ASSUMED/, "the approximation names itself");

  // fresh water costs her a little more
  const fw = intakeAtDraft({ dwt: 7_846, summer_draft_m: 7.8, allowed_draft_m: 6.5, fresh_water: true });
  assert.ok(fw.intake_mt! < r.intake_mt!, "6.5 m FW lifts less than 7.0 m salt");

  // a ship whose marks are shallower than the limit simply loads full
  const full = intakeAtDraft({ dwt: 8_010, summer_draft_m: 5.5, allowed_draft_m: 7.0 });
  assert.equal(full.dwt_at_draft_mt, 8_010, "VOLGA's 5.5 m marks are inside the 7 m limit — full deadweight");
  assert.match(full.basis, /she loads full/);
});

test("X44.2: implausible statics are FLAGGED, never computed on confidently", () => {
  // ASTROL 2 in the live registry: 8,100 dwt on 3.70 m marks. No such hull.
  assert.equal(draftPlausible(8_100, 3.70), false, "2,189 dwt per metre is not physics");
  assert.equal(intakeAtDraft({ dwt: 8_100, summer_draft_m: 3.7, allowed_draft_m: 7.0 }).data_suspect, true);
  // real pairs pass
  assert.equal(draftPlausible(7_846, 7.8), true);
  assert.equal(draftPlausible(76_000, 14.2), true);
  // and a missing static is a NAMED gap, not a silent zero
  const noDraft = intakeAtDraft({ dwt: 8_000, summer_draft_m: null, allowed_draft_m: 7.0 });
  assert.equal(noDraft.intake_mt, null);
  assert.match(noDraft.basis, /UNKNOWN, never assumed/);
});

test("X44.3: the detour test decides basis-vs-berth — an insider is never routed back out", () => {
  // outsider: at Constanta, Sulina lies on her way up to Orlivka
  const outsider = detourTest({ toBasisNm: 90, basisToBerthNm: 60, toBerthNm: 148 });
  assert.equal(outsider.target, "basis");
  assert.match(outsider.basis, /PRESENT AT THE BASIS/);

  // insider: already at Reni, upriver PAST Sulina — going back would be 100+ nm
  const insider = detourTest({ toBasisNm: 95, basisToBerthNm: 60, toBerthNm: 35 });
  assert.equal(insider.target, "berth");
  assert.ok(insider.detour_nm > 25);
  assert.match(insider.basis, /never route an insider back out/);
});

test("X44.1: the assembled spec for the real Orlivka cargo", () => {
  const spec = buildCargoSpec({
    qty_mt: 6_300,
    sf: 47,
    allowed_draft_m: 7.0,
    fresh_water: false,
    terms_text: "Min 6300 upto FCC in OO of bulk wheat, sf abt 46-48 wog, 7m max sailing allowed draft",
  });
  assert.equal(spec.quantity.regime, "floor_open_ceiling");
  assert.equal(spec.quantity.max_mt, null);
  assert.ok(Math.abs(spec.sf_m3mt! - 1.331) < 0.01, "47 cft/mt ≈ 1.33 m³/mt");
  assert.ok(spec.required_cubic_m3! > 8_000 && spec.required_cubic_m3! < 8_700, `6,300 mt needs ~8,380 m³ grain (got ${spec.required_cubic_m3})`);
  assert.ok(spec.implied_classes.includes("coaster"), "a 6,300 mt river parcel is coaster work");
  assert.ok(spec.implied_min_dwt! < 7_000, `floor ~6,500 with coaster constants, not 7,600+ (got ${spec.implied_min_dwt})`);
  assert.ok(spec.notes.some((n) => /NO UPPER DEADWEIGHT CAP/.test(n)));
  assert.ok(spec.notes.some((n) => /Summer marks deeper than 7 m are\s+NOT a disqualification/.test(n)));

  // and the geometry speed follows the spec, not a fleet-wide 13.5 kn
  const sp = specServiceSpeedKn(spec);
  assert.equal(sp.kn, 10.0, "a coaster cargo plans on coaster speed — the 2,637 nm circle came from 13.5");
  assert.match(sp.basis, /not a fleet-wide default/);
});

test("X44.1: sf normalization handles both conventions", () => {
  assert.ok(Math.abs(sfToM3mt(47)! - 1.331) < 0.01, "cft convention");
  assert.equal(sfToM3mt(1.33), 1.33, "m³/mt passes through");
  assert.equal(sfToM3mt(null), null);
});

/* ── X44.9 the plausibility guard ── */

test("X44.9: a board an order of magnitude under the market prior is an INSTRUMENT FAILURE", async () => {
  const { normalizeVerdict, plausible, threeDimensionallySufficient } = await import("../lib/copilot/reasoning-loop");
  const thin = {
    verdict: "sufficient" as const,
    count_assessment: { target: 6, held: 6, ok: true },
    coverage_assessment: { laycan_windows_served: 1, unserved: [], ok: true },
    plausibility_assessment: { prior: 146, held: 6, ok: false, suspect_instrument: "sweep coverage — the circle is 13% tiled" },
    analysis: "six candidates, all workable",
  };
  // count and coverage both pass — only the prior catches it
  assert.equal(plausible(thin), false);
  assert.equal(threeDimensionallySufficient(thin), false);
  const n = normalizeVerdict(thin);
  assert.equal(n.verdict, "insufficient", "the claim is OVERRIDDEN, not believed");
  assert.match(n.analysis, /SUSPECT THE INSTRUMENTS, NOT THE MARKET/);
  assert.match(n.analysis, /sweep coverage/, "the doubted instrument is named");

  // no prior available → not a failure; absence of a base rate is not evidence
  const noPrior = { ...thin, plausibility_assessment: { prior: null, held: 6, ok: true } };
  assert.equal(plausible(noPrior), true);
  assert.equal(normalizeVerdict(noPrior).verdict, "sufficient");

  // a board consistent with the prior passes
  const healthy = { ...thin, plausibility_assessment: { prior: 146, held: 84, ok: true } };
  assert.equal(normalizeVerdict(healthy).verdict, "sufficient");
});

test("X44.9: market_density is registry-resident and reachable by the seat (X44.0)", async () => {
  const { getCapability } = await import("../lib/copilot/registry");
  const cap = getCapability("market_density");
  assert.ok(cap, "the prior is a first-class instrument the seat can commission");
  assert.equal(cap!.class, "read");
  assert.match(cap!.description, /base rate/i);
  assert.match(cap!.description, /instrument failure/i, "the doctrine tells the planner what a low count means");
  assert.equal(cap!.input.safeParse({ basin: "black sea" }).success, true);
  const { reasonUserPrompt } = await import("../lib/copilot/reasoning-seat");
  const prompt = reasonUserPrompt({ seat: "charterer", goal: "g", pass: 1, tokensSpent: 0, outcomes: [] });
  assert.match(prompt, /PLAUSIBILITY/, "the third dimension is asked for in the real prompt");
  assert.match(prompt, /market_density/, "…and the instrument that answers it is named");
});

test("X44.1: the FCC clause is read from `raw` — where register_order actually stores it", () => {
  // Live miss: the lane read terms.terms_text / terms.text, register_order
  // persists the desk's verbatim line under `raw`. The clause was invisible,
  // the ceiling stayed on, and the board kept its 11 candidates.
  const src = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");
  assert.ok(/\[terms\.raw, terms\.terms_text, terms\.text, terms\.cargo\]/.test(src),
    "all the keys the desk's line might live under are read");
  assert.ok(src.includes("buildCargoSpec({"), "and the spec is built from them");
  assert.ok(src.includes("open_ceiling: cargoSpec.quantity.max_mt == null"), "the band takes the spec's ceiling");
  assert.ok(src.includes("constants_mt: specClass.constants_mt"), "…and the resolved class's constants");
});
