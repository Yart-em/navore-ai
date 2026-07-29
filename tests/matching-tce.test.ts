/**
 * Funnel v2 stage 3 (Market-Execution-SOW X2.4/X2.5/X2.8): intake binding via
 * the REAL voyage-v2 engine, required-freight ranking (TCE, not proximity),
 * and the seat-aware verdict. The ranking-flip pin is the heart of it: a
 * candidate can win confidence × freshness × proximity and still lose the
 * board on earnings.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { runMatchingFunnel, type CargoRequirement, type TonnageCandidate } from "../lib/engine/matching/funnel";
import { buildMiniEstimateInput } from "../lib/engine/matching/tce";

const NOW = new Date("2026-07-26T00:00:00Z");

const REQ: CargoRequirement = {
  qty_mt: 45000,
  load_port: "BRSSZ",
  disch_port: "NLRTM",
  laycan_from: "2026-08-10",
  laycan_to: "2026-08-20",
};

const cand = (over: Partial<TonnageCandidate>): TonnageCandidate => ({
  name: "MV TEST",
  dwt: 56732,
  vessel_class: "supramax",
  confidence: 0.9,
  open_port: "BRSSZ",
  open_date: "2026-07-25",
  open_date_source: "sourced",
  ...over,
});

/* ─── X2.4: intake binding ─── */

test("X19.2 (supersedes the X2.4 drop): an over-stowed handysize is PART-FIT — a verdict with the binding constraint named, never a rejection", () => {
  const handy = cand({ name: "MV SMALL", dwt: 33400, vessel_class: "handysize" });
  const r = runMatchingFunnel({ ...REQ, stowage_factor: 52 }, [handy], { now: NOW });
  assert.equal(r.survivors.length, 1, "X19.2: part-fit is a verdict, not a rejection");
  const s = r.survivors[0];
  assert.ok(s.part_fit_mt != null && s.part_fit_mt < 45000, `part-fit at ${s.part_fit_mt} mt`);
  assert.ok((s.intake_constraint ?? "").length > 0);
  assert.ok(s.tce_basis!.some((t) => /LIFTABLE/.test(t)), "priced on the liftable program (X19.3)");
  assert.ok(s.flags.some((f) => /part cargo|two-port/.test(f)), "the desk options ride the verdict");
});

test("X2.4: a candidate that barely fits is kept and flagged marginal", () => {
  const tight = cand({ name: "MV TIGHT", dwt: 47000 });
  const r = runMatchingFunnel(REQ, [tight], { now: NOW });
  assert.equal(r.survivors.length, 1);
  assert.ok(r.survivors[0].flags.some((f) => f.includes("marginal intake")), r.survivors[0].flags.join(" | "));
});

test("X2.4: null-dwt candidates are priced on class-typical particulars and say so (never dropped for being unknown)", () => {
  const r = runMatchingFunnel(REQ, [cand({ dwt: null, open_date: "2026-08-08" })], { now: NOW });
  assert.equal(r.survivors.length, 1);
  assert.ok(r.survivors[0].tce_basis!.some((f) => f.includes("dwt unverified")));
  assert.ok(r.survivors[0].be_freight_usd_mt != null);
});

/* ─── X2.5: TCE, not proximity, ranks ─── */

test("X2.5: the ranking FLIPS — old score favors the idle candidate, earnings favor the on-time one", () => {
  // A: highest confidence, AT the load port, fresh — but opens 2026-07-24 and
  //    idles ~16 days to laycan_from (idle is priced inside the engine).
  // B: lower confidence, same port, opens 2026-08-09 — arrives inside the
  //    laycan with zero idle.
  const a = cand({ name: "MV EARLY", confidence: 0.95, open_date: "2026-07-24" });
  const b = cand({ name: "MV ONTIME", confidence: 0.6, open_date: "2026-08-09" });
  const r = runMatchingFunnel(REQ, [a, b], { now: NOW });

  assert.equal(r.survivors.length, 2);
  const [first, second] = r.survivors;
  assert.equal(first.name, "MV ONTIME", "TCE ranks the earnings winner first");
  assert.equal(second.name, "MV EARLY");
  // the tiebreaker claim is real: the OLD score genuinely preferred the loser
  assert.ok(second.score > first.score, `old score should favor MV EARLY (${second.score} vs ${first.score})`);
  assert.ok(second.idle_days! > 10, `MV EARLY should carry priced idle days, got ${second.idle_days}`);
  assert.ok(first.be_freight_usd_mt! < second.be_freight_usd_mt!);
});

test("X2.5: no phantom one-off bonus inflates the breakeven (the $60k desk-case bonus is zeroed)", () => {
  const assumed: string[] = [];
  const st = buildMiniEstimateInput(cand({}), REQ, "NLRTM", { ballast: 0, laden: 5400 }, assumed);
  assert.equal(st.t.bonus, 0, "one-off deal items are not a class breakeven");
  assert.ok(assumed.some((f) => f.includes("one-off")));
});

test("X2.5: early-arrival idle days make the breakeven measurably worse (idle priced, not just flagged)", () => {
  const early = cand({ name: "MV EARLY", open_date: "2026-07-24" });
  const ontime = cand({ name: "MV ONTIME", open_date: "2026-08-09" });
  const r = runMatchingFunnel(REQ, [early, ontime], { now: NOW });
  const e = r.survivors.find((s) => s.name === "MV EARLY")!;
  const o = r.survivors.find((s) => s.name === "MV ONTIME")!;
  const gap = e.be_freight_usd_mt! - o.be_freight_usd_mt!;
  assert.ok(gap > 1, `idle should cost > $1/mt on a 45k stem, got ${gap}`);
  assert.ok(e.tce_basis!.some((f) => f.includes("idle before laycan")));
});

test("X2.5: every ranked survivor carries its assumed-input ledger (the 'why #1' decomposition)", () => {
  const r = runMatchingFunnel(REQ, [cand({ open_date: "2026-08-09" })], { now: NOW });
  const s = r.survivors[0];
  assert.ok(s.be_freight_usd_mt! > 0);
  assert.ok(s.voyage_days! > 0);
  assert.ok(s.tce_basis!.some((f) => f.includes("class TC")), "the TC assumption is disclosed");
  assert.ok(s.tce_basis!.some((f) => f.includes("no SF")), "the unchecked volume check is disclosed");
});

test("X2.5: without a discharge port the funnel stays score-ranked and says why", () => {
  const { disch_port, ...noDisch } = REQ;
  const r = runMatchingFunnel(noDisch, [cand({ open_date: "2026-08-09" })], { now: NOW });
  assert.equal(r.survivors[0].be_freight_usd_mt, undefined);
  assert.ok(r.survivors[0].flags.some((f) => f.includes("TCE unpriced")));
});

/* ─── X2.8: seat-aware verdict ─── */

test("X2.8: the verdict line frames the same number per seat (§2.6b)", () => {
  const c = cand({ open_date: "2026-08-09" });
  const owner = runMatchingFunnel(REQ, [c], { now: NOW, acting_for: "owner" }).verdict!;
  assert.ok(owner.includes("owner floor $"));
  const charterer = runMatchingFunnel(REQ, [c], { now: NOW, acting_for: "charterer" }).verdict!;
  assert.ok(charterer.includes("charterer reference $"));
  const broker = runMatchingFunnel(REQ, [c], { now: NOW, acting_for: "broker" }).verdict!;
  assert.ok(broker.includes("owner floor") && broker.includes("charterer reference"));
  assert.ok(owner.includes("class TC"), "the TC basis is disclosed in every seat");
});
