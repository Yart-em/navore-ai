/**
 * The inverse funnel (Market-Execution-SOW X3.2 acceptance): one vessel ×
 * stems where the TCE order differs from the $/mt order — the engine ranks
 * EARNINGS, never the headline rate. Plus: intake-bound stem out with the
 * binding named, laycan-infeasible stem out with the ETA math in the reason,
 * no-rate stems kept and honestly unranked.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { runCargoFunnel, type VesselSpec, type CargoStem } from "../lib/engine/matching/cargo-funnel";

const NOW = new Date("2026-07-26T00:00:00Z");

const VESSEL: VesselSpec = {
  imo: 9123456,
  name: "MV OWNER",
  dwt: 56732,
  vessel_class: "supramax",
  built_year: 2013,
  open_port: "NLRTM",
  open_date: "2026-07-25",
  open_date_source: "sourced",
};

const stem = (over: Partial<CargoStem>): CargoStem => ({
  commodity: "grain",
  qty_mt: 45000,
  load_port: "NLRTM",
  disch_port: "GIGIB",
  laycan_from: "2026-08-10",
  laycan_to: "2026-08-20",
  confidence: 0.8,
  ...over,
});

/* The divergence set: high rate far vs lower rate near — TCE must disagree with $/mt.
 * (Vessel opens 2026-08-08 so neither stem carries idle — the divergence is
 * voyage economics, not idle pricing.) */
const FAR = stem({ commodity: "high-rate far", disch_port: "CNSHA", indicated_rate: { value: 40, unit: "usd_per_mt", currency: "USD" } });
const NEAR = stem({ commodity: "low-rate near", disch_port: "GIGIB", indicated_rate: { value: 28, unit: "usd_per_mt", currency: "USD" } });

test("X3.2 acceptance: the TCE order DIFFERS from the $/mt order (earnings rank, not headline rate)", () => {
  const r = runCargoFunnel({ ...VESSEL, open_date: "2026-08-08" }, [FAR, NEAR], { now: NOW });
  assert.equal(r.survivors.length, 2);
  const rateOrder = [FAR, NEAR].sort((a, b) => b.indicated_rate!.value - a.indicated_rate!.value).map((s) => s.commodity);
  const tceOrder = r.survivors.map((s) => s.commodity);
  assert.notDeepEqual(tceOrder, rateOrder, "TCE must not parrot the $/mt order");
  assert.equal(tceOrder[0], "low-rate near", "the short-haul stem earns more per day despite the lower rate");
  assert.ok(r.survivors[0].tce_usd_day! > r.survivors[1].tce_usd_day!);
});

test("X3.2: an intake-bound stem is OUT with the binding named, even at the best rate on the board", () => {
  const fat = stem({ commodity: "too heavy", qty_mt: 60000, indicated_rate: { value: 45, unit: "usd_per_mt", currency: "USD" } });
  const r = runCargoFunnel(VESSEL, [NEAR, fat], { now: NOW });
  assert.equal(r.survivors.length, 1);
  const drop = r.dropped.find((d) => d.stem.commodity === "too heavy")!;
  assert.equal(drop.stage, "spec");
  assert.ok(drop.reason.includes("exceeds intake"), drop.reason);
});

test("X3.2: a laycan-infeasible stem drops with the ETA math in the reason", () => {
  const dead = stem({ commodity: "dead stem", load_port: "BRSSZ", laycan_from: "2026-07-28", laycan_to: "2026-08-05" });
  const r = runCargoFunnel(VESSEL, [dead], { now: NOW });
  assert.equal(r.survivors.length, 0);
  assert.equal(r.dropped[0].stage, "laycan");
  assert.ok(/ETA \d{4}-\d{2}-\d{2} past laycan 2026-08-05 \([\d,]+ nm ballast from NLRTM/.test(r.dropped[0].reason), r.dropped[0].reason);
});

test("X3.2: a stem with no rate basis is kept, flagged, and ranked last — never silently dropped, never fabricating a rate", () => {
  const noRate = stem({ commodity: "quiet stem" });
  const r = runCargoFunnel(VESSEL, [NEAR, noRate], { now: NOW });
  assert.equal(r.survivors.length, 2);
  const last = r.survivors[r.survivors.length - 1];
  assert.equal(last.commodity, "quiet stem");
  assert.equal(last.rate_basis, "none");
  assert.equal(last.tce_usd_day, undefined);
  assert.ok(last.flags.some((f) => f.includes("no rate basis")));
});

test("X3.2: the cell pooled level prices stems without an indicated rate (basis disclosed)", () => {
  const quiet = stem({ commodity: "quiet stem" });
  const r = runCargoFunnel(VESSEL, [quiet], { now: NOW, cellRate: 20, cellRateNote: "supramax Cont→Med, 12h plane" });
  assert.equal(r.survivors[0].rate_basis, "cell");
  assert.ok(r.survivors[0].tce_usd_day != null);
  assert.ok(r.survivors[0].decomposition.some((d) => d.includes("cell pooled")));
});

test("X3.2: every ranked stem carries the 'why' decomposition (rate vs breakeven, ballast, idle, intake, TCE)", () => {
  const r = runCargoFunnel(VESSEL, [NEAR], { now: NOW });
  const d = r.survivors[0].decomposition.join(" · ");
  for (const needle of ["rate $28/mt", "breakeven", "ballast", "intake", "TCE $"]) {
    assert.ok(d.includes(needle), `decomposition missing "${needle}": ${d}`);
  }
});

test("X3.2: charterer max-age and gear constraints drop only when STATED (never guessed)", () => {
  const strict = stem({ commodity: "strict", max_age_y: 10 });
  const r = runCargoFunnel(VESSEL, [strict], { now: NOW });
  assert.equal(r.survivors.length, 0, "2013-built vessel vs max 10y in 2026");
  assert.ok(r.dropped[0].reason.includes("max age"));

  const gearedStem = stem({ commodity: "geared-only", needs_geared: true });
  const gearedVessel = { ...VESSEL, geared: false };
  const r2 = runCargoFunnel(gearedVessel, [gearedStem], { now: NOW });
  assert.equal(r2.survivors.length, 0);
  assert.equal(r2.dropped[0].reason, "not geared");
});

test("X3.2: garbage stem dates fail loudly at the door, never silently feasible", () => {
  assert.throws(() => runCargoFunnel(VESSEL, [stem({ laycan_to: "next friday" })], { now: NOW }), /laycan_to/);
});

test("garbage open_date keeps the stem with a flag — never a RangeError (the bounty H4)", () => {
  const r = runCargoFunnel({ ...VESSEL, open_date: "ppt" }, [stem({})], { now: NOW });
  assert.equal(r.survivors.length, 1);
  assert.ok(r.survivors[0].flags.some((f) => f.includes("open_date") && f.includes("unparseable")));
  assert.equal(r.survivors[0].tce_usd_day, undefined, "unverifiable feasibility → no priced TCE");
});

test("a zero indicated rate is 'none heard', never priced as free freight", () => {
  const r = runCargoFunnel(VESSEL, [stem({ indicated_rate: { value: 0, unit: "usd_per_mt", currency: "USD" } })], { now: NOW });
  assert.equal(r.survivors[0].rate_basis, "none");
});

test("cargo laycan_to is END-OF-DAY: ETA on the cancelling date survives", () => {
  const onDate = stem({ laycan_from: "2026-08-10", laycan_to: "2026-08-20" });
  const r = runCargoFunnel({ ...VESSEL, open_port: "NLRTM", open_date: "2026-08-19" }, [onDate], { now: NOW });
  // vessel at the load port, ballast 0 nm + 1 d buffer → ETA 2026-08-20
  assert.equal(r.dropped.filter((d) => d.stage === "laycan").length, 0);
  assert.equal(r.survivors.length, 1);
});

test("panamax stems carry the ultramax-particulars flag and the blanket assumed ledger", () => {
  const r = runCargoFunnel({ ...VESSEL, vessel_class: "panamax" }, [stem({})], { now: NOW });
  assert.ok(r.survivors[0].flags.some((f) => f.includes("ultramax particulars")));
  assert.ok(r.survivors[0].flags.some((f) => f.includes("one-off deal items zeroed")));
});
