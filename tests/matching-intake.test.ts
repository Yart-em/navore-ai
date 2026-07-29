import { test } from "node:test";
import assert from "node:assert/strict";
import { restrictiveDraft, liftableIntake, SULINA_BAR_DRAFT_M, RIVER_WATER_DENSITY } from "../lib/engine/matching/intake";
import { runMatchingFunnel, type TonnageCandidate } from "../lib/engine/matching/funnel";

/**
 * X19 — draft-limited intake: "part-fit at N mt" is a verdict, not a
 * rejection; the chain's most restrictive draft binds; TCE prices the
 * LIFTABLE program. The acceptance scenario is the Kimi-QA one: a Danube
 * screening including handysizes returns them part-fit with the bar named.
 */

const NOW = new Date("2026-07-25T00:00:00Z");

test("restrictiveDraft: ocean hull on a river leg binds at the Sulina bar; sea-river class at the X13.4 cap; register and requirement caps join the min", () => {
  const ocean = restrictiveDraft(
    [{ code: "UAIZM", leg: "load" }, { code: "TRISK", leg: "disch" }],
    { vesselClass: "handysize" },
  );
  assert.equal(ocean?.draft_m, SULINA_BAR_DRAFT_M);
  assert.equal(ocean?.river, true);
  assert.match(ocean!.label, /Sulina bar/);

  const coaster = restrictiveDraft(
    [{ code: "UAIZM", leg: "load" }],
    { vesselClass: "sea_river" },
  );
  assert.equal(coaster?.draft_m, 4.7);
  assert.match(coaster!.label, /class cap/);

  const reg = restrictiveDraft(
    [{ code: "NLRTM", leg: "load" }, { code: "TRISK", leg: "disch" }],
    { vesselClass: "handysize", portDraft: (c) => (c === "NLRTM" ? 15.0 : null), requirementCap: 12.0 },
  );
  assert.equal(reg?.draft_m, 12.0, "the requirement cap is the min");
  assert.equal(reg?.river, false);

  const stale = restrictiveDraft([{ code: "NLRTM", leg: "load" }], { portDraft: () => 15.0 });
  assert.match(stale!.stale_note!, /static register value/, "register values carry the X19.4 freshness note");
});

test("liftableIntake: a 30k handysize into the Danube lifts a fraction — the bar named verbatim", () => {
  const r = liftableIntake(
    { dwt: 30000, draft_m: 9.7, vessel_class: "handysize" },
    restrictiveDraft([{ code: "UAIZM", leg: "load" }], { vesselClass: "handysize" }),
    47,
  );
  assert.ok(r.liftable_mt > 8000 && r.liftable_mt < 22000, `liftable ${r.liftable_mt} should be a fraction of 30k dwt`);
  assert.equal(r.bound_by, "draft");
  assert.match(r.constraint, /draft-bound at [\d,]+ mt by Sulina bar 7\.2 m/);
  assert.ok(r.assumed.some((a) => /brackish/.test(a)), `${RIVER_WATER_DENSITY} DWA named`);
});

test("the funnel: a handysize on a Danube stem is part-fit with the bar named, priced on the liftable program", () => {
  const handy: TonnageCandidate = {
    name: "MV HANDY", dwt: 30000, vessel_class: "handysize", draft_m: 9.7, built_year: 2015,
    open_port: "ROCND", open_date: "2026-07-24", confidence: 0.9,
  };
  const coaster: TonnageCandidate = {
    name: "MV COASTER", dwt: 6000, vessel_class: "sea_river", draft_m: 4.5, built_year: 2012,
    open_port: "ROCND", open_date: "2026-07-24", confidence: 0.9,
  };
  const r = runMatchingFunnel(
    { qty_mt: 20000, load_port: "UAIZM", disch_port: "TRISK", laycan_from: "2026-08-01", laycan_to: "2026-08-20", stowage_factor: 47 },
    [handy, coaster],
    { now: NOW },
  );
  assert.equal(r.survivors.length, 2, "part-fit is a verdict, not a rejection — both survive");
  const h = r.survivors.find((s) => s.name === "MV HANDY")!;
  assert.ok(h.part_fit_mt != null && h.part_fit_mt > 14000 && h.part_fit_mt < 20000, `handy part-fit at ${h.part_fit_mt} mt — a fraction of her 30k dwt, computed by the engine's own intake formula (preset TPC)`);
  assert.match(h.intake_constraint!, /Sulina bar 7\.2 m/);
  assert.ok(h.flags.some((f) => /two-port loading/.test(f)), "the desk options ride the verdict");
  assert.ok(h.tce_basis!.some((t) => /LIFTABLE/.test(t)), "X19.3: priced on the liftable program, never dwt");
  const c = r.survivors.find((s) => s.name === "MV COASTER")!;
  assert.ok(c.part_fit_mt != null && c.part_fit_mt < 6000, "the coaster part-fits too — on deadweight, NOT draft (her marks are her marks)");
  assert.match(c.intake_constraint!, /bound by (deadweight|grain)/);
  assert.ok(!/Sulina bar/.test(c.intake_constraint!), "the bar does not bind a sea-river design");
  assert.equal(r.dropped.filter((d) => d.stage === "intake").length, 0);
});

test("a vessel that cannot lift ANYTHING on the itinerary is the only true refusal", () => {
  const tiny: TonnageCandidate = {
    name: "MV TINY", dwt: 500, vessel_class: "sea_river", draft_m: 3.0, built_year: 2015,
    open_port: "ROCND", open_date: "2026-07-24", confidence: 0.9,
  };
  const r = runMatchingFunnel(
    { qty_mt: 10000, load_port: "UAIZM", disch_port: "TRISK", laycan_from: "2026-08-01", laycan_to: "2026-08-20" },
    [tiny],
    { now: NOW },
  );
  assert.equal(r.survivors.length, 0);
  assert.match(r.dropped[0].reason, /cannot lift anything on this itinerary/);
});

test("an ocean hull too deep for the bar even in ballast is refused on TRANSIT, honestly early", () => {
  const fat: TonnageCandidate = {
    name: "MV FAT", dwt: 1500, vessel_class: "handysize", draft_m: 12.0, built_year: 2015,
    open_port: "ROCND", open_date: "2026-07-24", confidence: 0.9,
  };
  const r = runMatchingFunnel(
    { qty_mt: 10000, load_port: "UAIZM", disch_port: "TRISK", laycan_from: "2026-08-01", laycan_to: "2026-08-20" },
    [fat],
    { now: NOW },
  );
  assert.equal(r.survivors.length, 0);
  assert.match(r.dropped[0].reason, /cannot reach the river load port even empty/);
});

test("draft no longer spec-drops (X19.2) — it binds intake downstream", () => {
  const deep: TonnageCandidate = {
    name: "MV DEEP", dwt: 56732, vessel_class: "supramax", draft_m: 12.8, built_year: 2013,
    open_port: "BRSSZ", open_date: "2026-07-20", confidence: 0.9,
  };
  const r = runMatchingFunnel(
    { qty_mt: 45000, load_port: "EGALY", disch_port: "NLRTM", laycan_from: "2026-08-01", laycan_to: "2026-08-25", max_draft_m: 10.0 },
    [deep],
    { now: NOW },
  );
  assert.equal(r.dropped.filter((d) => d.stage === "spec").length, 0, "no spec drop on draft");
  const s = r.survivors[0];
  assert.ok(s?.part_fit_mt != null || r.dropped.length === 1, "the draft binds as part-fit, never as a spec refusal");
});
