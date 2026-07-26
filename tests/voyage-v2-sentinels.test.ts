/**
 * Bounty-round regression tests: DWA/salinity, pathological sentinels,
 * negative-DA reconciliation, over-intake flag, constant-time secret compare.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { intake, modes, runMode, cash } from "../lib/engine/voyage-v2/engine";
import { alicia } from "../lib/engine/voyage-v2/fixtures";
import { secretEquals } from "../lib/secret-compare";
import type { EstimateInput } from "../lib/engine/voyage-v2/types";

test("DWA: brackish dock water shrinks intake, salt water is identity", () => {
  const st = alicia();
  const salt = intake({ ...st, v: { ...st.v, waterDensity: 1.025 } });
  const brackish = intake({ ...st, v: { ...st.v, waterDensity: 1.005 } });
  assert.equal(salt.water_density, 1.025);
  assert.equal(salt.density_note, null);
  assert.ok(brackish.dwtAtDraft < salt.dwtAtDraft, "lighter water displaces less at the same mark");
  assert.ok(Math.abs(brackish.dwtAtDraft - salt.dwtAtDraft * (1.005 / 1.025)) < 1);
  assert.match(brackish.density_note!, /DWA applied/);
});

test("over-intake is flagged, never silently loaded", () => {
  const st = alicia();
  const i = intake(st);
  assert.equal(i.requested, 46000);
  assert.equal(i.over_intake, false);
  const greedy = intake({ ...st, c: { ...st.c, qty: 60000 } });
  assert.equal(greedy.over_intake, true, "60k asked vs 55.6k capacity must flag loudly");
  assert.equal(greedy.max, 55608, "capacity unchanged — the cap holds");
});

test("acHire=100% yields null breakevens, never Infinity/NaN", () => {
  const st = alicia();
  st.t.acHire = 100;
  const m = modes(st);
  assert.equal(m.F.beHire, null);
  assert.equal(m.F.minHire, null);
  assert.equal(m.F.window, null);
  assert.ok(isFinite(m.F.tce));
});

test("negative DA (rebate) hits the cash ledger exactly as the P&L", () => {
  const st = alicia();
  st.rows[1].da = -20000; // a rebate at Rostock
  const m = modes(st);
  const R = runMode(st, { balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF });
  const c = cash(st, R, m.F);
  const daEvent = c.pts.find((_, i) => i > 0 && c.pts[i].v - c.pts[i - 1].v === 20000);
  assert.ok(daEvent, "the rebate must appear as +20k in the ledger");
  // P&L sums the same DA sign-flipped — das include the rebate
  assert.ok(m.F.das === R.da, "P&L das must equal the run's da sum, sign included");
});

test("garbage weather factor cannot produce negative sea days", () => {
  const st = alicia();
  st.rows[1].wf = -500;
  const R = runMode(st, { balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF });
  for (const leg of R.legs) assert.ok(leg.d >= 0 && leg.pd >= 0);
  assert.ok(R.days >= 0);
});

test("secretEquals is constant-time-shaped and correct", () => {
  assert.equal(secretEquals("abc", "abc"), true);
  assert.equal(secretEquals("abc", "abd"), false);
  assert.equal(secretEquals("", "abc"), false);
  assert.equal(secretEquals("", ""), true);
});

test("intake never returns a negative capacity at pathological deductions", () => {
  const st = alicia();
  st.v.rob = 999999;
  st.v.draftAllow = 0;
  const i = intake(st);
  assert.ok(i.max >= 0 && i.avail >= 0 && i.dwtAtDraft >= 0);
});
