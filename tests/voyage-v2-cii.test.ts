/**
 * CII/EEXI tests (S13): warranted cap binds, CII band on total CO2, flag when degrading.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { ciiScore, runMode, sweep } from "../lib/engine/voyage-v2/engine";
import { alicia } from "../lib/engine/voyage-v2/fixtures";
import type { EstimateInput } from "../lib/engine/voyage-v2/types";

test("the sweep caps at the warranted EPL max and says so", () => {
  const st = alicia();
  st.v.epl_kn_max = 12.0;
  const s = sweep(st);
  assert.ok(s.pts.every((p) => p.kn <= 12.0), "no speeds above the warranted max — they are not attainable");
  assert.equal(s.capped_by_epl, true, "the cap binds and is disclosed (full speed 12.9 > 12.0)");
  const uncapped = sweep(alicia());
  assert.equal(uncapped.capped_by_epl, false);
});

test("CII band on TOTAL fuel CO2, not the ETS-scoped share", () => {
  const st: EstimateInput = alicia();
  const R = runMode(st, { balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF });
  const c = ciiScore(st, R);
  assert.ok(c);
  const nm = R.legs.reduce((a, l) => a + l.d * 24 * l.kn, 0);
  const expected = (R.fo * 3.114 + R.mgo * 3.206) * 1e6 / (st.v.dwt * nm);
  assert.ok(Math.abs(c!.attained_g_tnm - expected) < 0.001, `attained ${c!.attained_g_tnm} vs total-fuel ${expected}`);
  assert.ok(["A", "B", "C", "D", "E"].includes(c!.band));
  assert.equal(c!.degrades_required, null, "no required band declared → no flag");
});

test("a voyage outside the vessel's required band flags it", () => {
  const st = alicia();
  st.v.cii_required_band = "A";
  const R = runMode(st, { balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF });
  const c = ciiScore(st, R);
  if (c!.band === "A") {
    assert.equal(c!.degrades_required, false);
  } else {
    assert.equal(c!.degrades_required, true);
    assert.match(c!.note, /outside the required A band/);
  }
});

test("no distance, no score — and no NaN", () => {
  const st = alicia();
  st.rows = st.rows.map((r) => ({ ...r, nm: 0 }));
  const R = runMode(st, { balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF });
  assert.equal(ciiScore(st, R), null);
});
