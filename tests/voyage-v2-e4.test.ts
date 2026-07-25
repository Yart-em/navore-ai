/**
 * E4 tests: canal tariff tables + sensitivity grid.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { CANAL_TARIFF_VERSION, panamaPackage, priceCanal, suezPackage } from "../lib/engine/voyage-v2/canal-tariffs";
import { sensitivityGrid } from "../lib/engine/voyage-v2/engine";
import { estimate } from "../lib/engine/voyage-v2/compose";
import { alicia, suez } from "../lib/engine/voyage-v2/fixtures";
import type { EstimateInput } from "../lib/engine/voyage-v2/types";

test("a canal package is itemized — tolls PLUS agency, pilotage, tugs, booking", () => {
  const suez = suezPackage({ dwt: 63500 });
  assert.equal(suez.version, CANAL_TARIFF_VERSION);
  assert.equal(suez.source, "assumed");
  assert.ok(suez.lines.length >= 3, "components itemized, never a bare toll");
  assert.ok(suez.lines.some((l) => l.component.includes("tolls")));
  assert.ok(suez.lines.some((l) => /agency/i.test(l.component)));
  assert.ok(suez.lines.some((l) => /pilotage|towage/i.test(l.component)));
  assert.equal(suez.total_usd, suez.lines.reduce((a, l) => a + l.usd, 0));

  const panama = panamaPackage({ dwt: 63500 });
  assert.ok(panama.lines.some((l) => /booking/i.test(l.component)), "Panama booking slot is its own line");
});

test("tolls scale with vessel size, and the user-entered package always wins", () => {
  const small = suezPackage({ dwt: 33400 });
  const big = suezPackage({ dwt: 82000 });
  assert.ok(big.total_usd > small.total_usd);
  assert.equal(priceCanal("kiel", { dwt: 33400 }).canal, "kiel");
});

test("compose auto-prices the canal from the tariff table only when the route transits it", () => {
  // the suez fixture routes Canakkale→Kandla with a canal row and x.canal set:
  const withUser = estimate(suez());
  assert.equal(withUser.input.x.canal, 285000, "user-entered package wins over the table");

  // alicia transits no canal → no package
  const noCanal = estimate(alicia());
  assert.equal(noCanal.canal_packages, undefined);

  // a bare GIGIB→CNSHA voyage (Gibraltar→Shanghai routes via Suez by default)
  const st = alicia();
  st.rows = [
    { port: "Gibraltar", unlocode: "GIGIB", purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
    { port: "Shanghai", unlocode: "CNSHA", purpose: "disch", eu: false, ecaPort: false, wf: 0, qty: 46000, rate: 8000, terms: 1.0, turn: 12, extra: 0, da: 40000 },
  ];
  st.x = { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 };
  const out = estimate(st as EstimateInput);
  assert.ok(out.canal_packages && out.canal_packages[0].canal === "suez", "the route transits Suez — the table prices it");
  assert.ok(out.input.x.canal > 0, "package lands in the transit line");
  assert.equal(out.input.flags?.canal_package?.source, "assumed");
});

test("the sensitivity grid is freight ±10% × bunker ±15%, best-mode TCE per cell", () => {
  const g = sensitivityGrid(alicia());
  assert.equal(g.freightPct.length, 5);
  assert.equal(g.bunkerPct.length, 5);
  assert.equal(g.tce.length, 5);
  assert.equal(g.tce[0].length, 5);
  const mid = g.tce[2][2];
  assert.ok(mid > 30000, "center cell is the base case");
  // monotonic directions: freight up never lowers TCE, bunker up never raises it
  for (let i = 1; i < 5; i++) {
    assert.ok(g.tce[i][2] >= g.tce[i - 1][2], "freight ↑ ⇒ TCE ↑");
    assert.ok(g.tce[2][i] <= g.tce[2][i - 1], "bunker ↑ ⇒ TCE ↓");
  }
});
