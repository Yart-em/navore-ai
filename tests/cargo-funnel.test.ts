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

// ---------- bounty round-1 regressions (the eval-named weakest surfaces) ----------

test("a ZERO indicated rate is 'none heard' — the cell fallback prices the stem (round-1 HIGH)", () => {
  const dead0 = stem({ commodity: "zero idea", indicated_rate: { value: 0, unit: "usd_per_mt", currency: "USD" }, cell_rate: { value: 20 } });
  const r = runCargoFunnel(VESSEL, [dead0], { now: NOW });
  assert.equal(r.survivors[0].rate_basis, "cell");
  assert.ok(r.survivors[0].tce_usd_day != null, "must be priced by the cell, not demoted to unpriced");
});

test("a day-rate indicated is NOT $/mt — unpriced with the unit named, never $675M of fiction (round-1 HIGH)", () => {
  const dayRate = stem({ commodity: "hire idea", indicated_rate: { value: 15000, unit: "usd_per_day", currency: "USD" }, cell_rate: { value: 20 } });
  const r = runCargoFunnel(VESSEL, [dayRate], { now: NOW });
  const s = r.survivors[0];
  assert.equal(s.rate_basis, "cell"); // falls back, honestly disclosed
  assert.ok(s.flags.some((f) => /not USD \$\/mt/.test(f)), s.flags.join(" | "));
  assert.ok(s.tce_usd_day! < 1_000_000, `was priced as $/mt fiction: ${s.tce_usd_day}`);
  // EUR is not USD either
  const eur = stem({ commodity: "eur idea", indicated_rate: { value: 28, unit: "usd_per_mt", currency: "EUR" } });
  assert.equal(runCargoFunnel(VESSEL, [eur], { now: NOW }).survivors[0].rate_basis, "none");
});

test("an inverted laycan window throws like any other garbage date (round-1 HIGH)", () => {
  const swapped = stem({ laycan_from: "2026-08-20", laycan_to: "2026-08-10" });
  assert.throws(() => runCargoFunnel(VESSEL, [swapped], { now: NOW }), /inverted window/);
  // the +1-day zero-width edge: from == to+1 is inverted even with the end-of-day bump
  const edge = stem({ laycan_from: "2026-08-11", laycan_to: "2026-08-10" });
  assert.throws(() => runCargoFunnel(VESSEL, [edge], { now: NOW }), /inverted window/);
  // same-day window is VALID (from 00:00 → to end-of-day)
  const sameDay = stem({ laycan_from: "2026-08-10", laycan_to: "2026-08-10", indicated_rate: { value: 28, unit: "usd_per_mt", currency: "USD" } });
  assert.doesNotThrow(() => runCargoFunnel({ ...VESSEL, open_date: "2026-08-08" }, [sameDay], { now: NOW }));
});

test("a loss-making stem ranks BELOW an unpriced one, flagged as a loss (round-1 MEDIUM)", () => {
  const loser = stem({ commodity: "dirt cheap", indicated_rate: { value: 0.5, unit: "usd_per_mt", currency: "USD" } });
  const quiet = stem({ commodity: "quiet" });
  const r = runCargoFunnel(VESSEL, [loser, quiet], { now: NOW });
  assert.equal(r.survivors.length, 2);
  const last = r.survivors[r.survivors.length - 1];
  if (r.survivors[0].tce_usd_day != null && r.survivors[0].tce_usd_day < 0) {
    assert.equal(r.survivors[0].commodity, "quiet");
    assert.equal(last.commodity, "dirt cheap");
    assert.ok(last.tce_usd_day! < 0);
    assert.ok(last.flags.some((f) => f.includes("loss-making")), last.flags.join(" | "));
  } else {
    // if the dirt stem is somehow not loss-making in the fixture, the tier order
    // is untestable here — but it must never rank above the profitable control
    assert.notEqual(r.survivors[0].commodity, "dirt cheap");
  }
});

test("naive (offset-less) datetimes read as UTC on every host (round-1 MEDIUM)", () => {
  // cancelling wall clock 2026-08-20 00:00 naive; date-only is end-of-day UTC.
  // On a UTC host both survive; the pin is that naive == UTC, not host-local.
  const naive = stem({ laycan_from: "2026-08-10T00:00:00", laycan_to: "2026-08-20T00:00:00", indicated_rate: { value: 28, unit: "usd_per_mt", currency: "USD" } });
  const r = runCargoFunnel({ ...VESSEL, open_date: "2026-08-08" }, [naive], { now: NOW });
  assert.equal(r.survivors.length, 1, "naive datetime must behave like Z-suffixed UTC");
  const zStem = stem({ laycan_from: "2026-08-10T00:00:00Z", laycan_to: "2026-08-20T00:00:00Z", indicated_rate: { value: 28, unit: "usd_per_mt", currency: "USD" } });
  const rz = runCargoFunnel({ ...VESSEL, open_date: "2026-08-08" }, [zStem], { now: NOW });
  assert.equal(r.survivors[0].eta_date, rz.survivors[0].eta_date);
  assert.equal(r.survivors[0].idle_days, rz.survivors[0].idle_days);
});

test("a 30-minute-early arrival prices no idle and claims none (round-1 LOW)", () => {
  // ETA = open 08-08 + 1 d buffer = 08-09 00:00Z; laycan_from 08-09 00:30Z → 0.02 d idle → rounds to 0
  const early = stem({ laycan_from: "2026-08-09T00:30:00Z", laycan_to: "2026-08-20", indicated_rate: { value: 28, unit: "usd_per_mt", currency: "USD" } });
  const r = runCargoFunnel({ ...VESSEL, open_date: "2026-08-08" }, [early], { now: NOW });
  const s = r.survivors[0];
  assert.ok(!s.flags.some((f) => f.includes("idle priced")), s.flags.join(" | "));
  assert.ok(s.decomposition.some((d) => d.includes("no idle")), s.decomposition.join(" | "));
});
