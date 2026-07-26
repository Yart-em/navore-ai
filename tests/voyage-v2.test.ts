/**
 * voyage-v2 acceptance tests (Voyage-Estimator-Spec §5).
 *
 * Golden fixture #1 — the ALICIA case — must reproduce the reference desk
 * outputs within ±2% each; the property tests guard the engine's invariants.
 *   npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { estimate } from "../lib/engine/voyage-v2/compose";
import { alicia, baltic, ecsa, suez } from "../lib/engine/voyage-v2/fixtures";
import { resolveLegs, VoyageRouteError } from "../lib/engine/voyage-v2/route";
import { runMode, modes, intake } from "../lib/engine/voyage-v2/engine";
import { routeBetween, knownZones } from "../lib/engine/routing";
import type { EstimateInput } from "../lib/engine/voyage-v2/types";

// ---------------------------------------------------------------------------
// Golden fixture #1 — the ALICIA case (spec §5)
// ---------------------------------------------------------------------------

test("ALICIA golden fixture reproduces the reference within ±2% per line", () => {
  const out = estimate(alicia());
  const F = out.modes.F;
  const E = out.modes.E;
  const checks: [string, number, number][] = [
    ["intake (stowage-bound)", out.intake.max, 55608],
    ["sea days, full", F.seaD, 13.38],
    ["sea days, eco", E.seaD, 14.5],
    ["port days", F.portD, 14.34],
    ["duration, full", F.days, 27.72],
    ["duration, eco", E.days, 28.84],
    ["TCE, full", F.tce, 36282],
    ["TCE, eco", E.tce, 35975],
    ["net result, full", F.result, -2318],
    ["net result, eco", E.result, 5446],
  ];
  const problems: string[] = [];
  for (const [label, got, want] of checks) {
    const pct = Math.abs(((got - want) / Math.abs(want)) * 100);
    if (pct > 2) problems.push(`${label}: ${got.toFixed(2)} vs reference ${want} = ${pct.toFixed(2)}% > ±2%`);
  }
  assert.deepEqual(problems, []);
  assert.equal(out.intake.binding, "grain volume / stowage factor");
});

test("ALICIA emissions line stays close to the reference (±2%, diagnostic)", () => {
  const out = estimate(alicia());
  const emisF = out.modes.F.ets + out.modes.F.fueleu;
  const emisE = out.modes.E.ets + out.modes.E.fueleu;
  assert.ok(Math.abs((emisF - 67908) / 67908) <= 0.02, `full emissions ${emisF}`);
  assert.ok(Math.abs((emisE - 62239) / 62239) <= 0.02, `eco emissions ${emisE}`);
});

// ---------------------------------------------------------------------------
// Property tests (spec §5)
// ---------------------------------------------------------------------------

const all = { ecsa, suez, baltic, alicia } as const;

test("eco days are never less than full days", () => {
  for (const f of Object.values(all)) {
    const m = modes(f());
    assert.ok(m.E.days >= m.F.days, "eco must not be faster than full");
  }
});

test("intake never exceeds deadweight and names a binding constraint", () => {
  for (const f of Object.values(all)) {
    const st = f();
    const i = intake(st);
    assert.ok(i.max <= i.dwtAtDraft, "intake above deadweight at draft");
    assert.ok(i.binding.length > 0);
  }
});

test("P&L identity: income − costs ≡ result, both modes", () => {
  for (const f of Object.values(all)) {
    const m = modes(f());
    for (const p of [m.F, m.E]) {
      const lhs = p.net - p.voyage - p.hire;
      assert.ok(Math.abs(lhs - p.result) < 1e-6, `identity broken: ${lhs} vs ${p.result}`);
      // voyage is exactly the sum of its lines — no hidden cost
      const v = p.bunkers + p.das + p.transit + p.security + p.ets + p.fueleu + p.opex;
      assert.ok(Math.abs(v - p.voyage) < 1e-6, "voyage cost has an unitemized line");
    }
  }
});

test("monotonicity: freight up ⇒ TCE up; bunker price up ⇒ TCE down", () => {
  const st = ecsa();
  const base = modes(st).F;
  const dearerFreight = modes({ ...st, c: { ...st.c, freight: st.c.freight * 1.1 } }).F;
  assert.ok(dearerFreight.tce > base.tce);
  const dearerFuel = modes({ ...st, b: { pFo: st.b.pFo * 1.15, pMgo: st.b.pMgo * 1.15 } }).F;
  assert.ok(dearerFuel.tce < base.tce);
});

test("determinism: same input ⇒ byte-identical output", () => {
  const a = JSON.stringify(estimate(alicia()));
  const b = JSON.stringify(estimate(alicia()));
  assert.equal(a, b);
});

test("the eco-vs-full verdict is a first-class output with both columns priced", () => {
  const m = modes(suez());
  assert.ok(m.best === "E" || m.best === "F");
  assert.ok(m.F.result !== m.E.result, "the two modes must differ — the verdict is the point");
});

// ---------------------------------------------------------------------------
// S1 route resolution
// ---------------------------------------------------------------------------

test("S1 resolves un-priced legs through the routing engine", () => {
  const st = alicia();
  // a bare Gibraltar → Iskenderun voyage with no entered distance
  st.rows = [
    { port: "Gibraltar", unlocode: "GIGIB", purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
    { port: "Iskenderun", unlocode: "TRISK", purpose: "disch", eu: false, ecaPort: true, wf: 0, qty: 26000, rate: 8000, terms: 1.0, turn: 12, extra: 0, da: 34087 },
  ];
  const resolved = resolveLegs(st);
  const leg = resolved.route.legs[0];
  const direct = routeBetween("GIGIB", "TRISK");
  assert.equal(leg.nm, direct.distance_nm);
  assert.equal(leg.distance_source.source, "sourced");
  assert.ok(leg.eca_nm >= 0 && leg.eca_nm <= leg.nm, "ECA miles inside the leg");
  assert.equal(resolved.route.graph_version, direct.graph_version);
  // the Mediterranean SOx ECA must show up in the split for this leg
  assert.ok(leg.eca_nm > leg.nm * 0.5, `expected most of a Med leg to be ECA, got ${leg.eca_nm}/${leg.nm}`);
});

test("S1 keeps user-entered legs verbatim", () => {
  const resolved = resolveLegs(alicia());
  assert.equal(resolved.rows[1].nm, 230);
  assert.equal(resolved.route.legs[0].distance_source.source, "user");
});

test("a leg with neither distance nor UN/LOCODE fails loud", () => {
  const st = alicia();
  delete st.rows[5].nm;
  delete st.rows[5].eca;
  delete st.rows[5].unlocode;
  assert.throws(() => resolveLegs(st), VoyageRouteError);
});

test("isomorphic round-trip: client-path recompute ≡ server estimate, byte-equal (spec §5)", () => {
  // The Estimate Card recomputes with engine.ts on the resolved input; the
  // server prices with compose.ts. Same input must give the same numbers.
  const out = estimate(alicia());
  const st = out.input; // resolved — what the card edits
  const m = modes(st);
  assert.deepEqual(JSON.parse(JSON.stringify(m)), JSON.parse(JSON.stringify(out.modes)));
  // …and after a user edit (DA Hamburg +7k), still identical on both paths
  const edited = JSON.parse(JSON.stringify(st)) as typeof st;
  edited.rows[2].da += 7000;
  const serverPath = estimate(edited).modes;
  const clientPath = modes(edited);
  assert.deepEqual(JSON.parse(JSON.stringify(clientPath)), JSON.parse(JSON.stringify(serverPath)));
  assert.ok(serverPath.F.result < out.modes.F.result, "a bigger DA must cost result");
});

test("the routing artifact carries ECA zones for the S5 grade split", () => {
  const eca = knownZones().filter((z) => z.kind === "eca").map((z) => z.id);
  for (const want of ["eca_baltic", "eca_north_sea", "eca_med"]) {
    assert.ok(eca.includes(want), `${want} missing from the artifact`);
  }
});

test("APS delivery moves the ballast to owners' account", () => {
  const st = suez(); // aps fixture
  const F = runMode(st, { balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF });
  assert.ok(F.ownD > 0, "APS must book owner days before first load");
  const p = modes(st).F;
  assert.ok(p.ownDays > p.days, "owner clock covers the ballast too");
  assert.ok(p.minHire != null && p.minHire > 0 && p.beHire != null && p.beHire > 0, "both breakevens priced");
});

test("sweep reports an attainable optimum and never a negative day count", () => {
  const out = estimate(ecsa());
  assert.ok(out.sweep.pts.length > 5);
  for (const p of out.sweep.pts) assert.ok(p.days > 0);
  const worst = Math.min(...out.sweep.pts.map((p) => p.result));
  const best = Math.max(...out.sweep.pts.map((p) => p.result));
  assert.equal(out.sweep.best.result, best);
  assert.ok(best > worst, "speed must matter to voyage economics");
});

test("cash ledger: max exposure is negative and freight receipt lands at B/L + bank days", () => {
  const st = alicia();
  const out = estimate(st);
  assert.ok(out.cash.peak < 0, "a TC-in voyage spends before it earns");
  const fullRun = out.modes.F;
  const R = runMode(out.input, {
    balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF,
  });
  const idx = out.cash.pts.findIndex((p) => p.d === R.blDay + st.t.bankDays);
  assert.ok(idx > 0, `expected a ledger event at B/L day ${R.blDay} + ${st.t.bankDays} bank days`);
  const jump = out.cash.pts[idx].v - out.cash.pts[idx - 1].v;
  assert.ok(jump > 0, "the freight receipt is money IN");
  assert.ok(Math.abs(jump - (out.modes.F.net * st.t.recvPct) / 100) < 1, "receipt = net freight × receivable %");
  const maxD = Math.max(...out.cash.pts.map((p) => p.d));
  assert.ok(maxD >= fullRun.days + 30, "ledger must run past redelivery");
});
