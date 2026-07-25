/**
 * War-risk pricing tests (SOW F8): the stack prices against actual sea-miles.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { priceWarRisk } from "../lib/engine/voyage-v2/insurance";
import { estimate } from "../lib/engine/voyage-v2/compose";
import { alicia } from "../lib/engine/voyage-v2/fixtures";
import type { EstimateInput } from "../lib/engine/voyage-v2/types";

const AP = [
  { zone: "red_sea", ap_pct: 0.35 },
  { zone: "gulf_of_aden", ap_pct: 0.3 },
  { zone: "indian_ocean_hra", ap_pct: 0.15 },
];

test("premium = hull × AP% × days-in-zone ÷ 7, itemized per zone", () => {
  const r = priceWarRisk({ red_sea: 1050, gulf_of_aden: 350, eca_med: 900 }, 26e6, AP, { speedKn: 12.5, crewWarPerDay: 150 });
  assert.equal(r.lines.length, 2, "ECA zones are not JWC areas");
  const rs = r.lines.find((l) => l.zone === "red_sea")!;
  const days = 1050 / (12.5 * 24); // 3.5
  assert.equal(rs.days_in_zone, days);
  assert.equal(rs.premium_usd, Math.round(26e6 * 0.0035 * (days / 7)));
  assert.equal(rs.crew_war_usd, Math.round(days * 150));
  assert.equal(r.total_usd, r.warAp_usd + r.crew_war_usd);
});

test("a zone with no quote gets no invented premium", () => {
  const r = priceWarRisk({ red_sea: 1000 }, 26e6, [], {});
  assert.equal(r.lines.length, 0);
  assert.equal(r.total_usd, 0);
});

test("compose auto-prices the stack on a Suez routing; user-entered lines win", () => {
  const st = alicia() as EstimateInput;
  st.rows = [
    { port: "Gibraltar", unlocode: "GIGIB", purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
    { port: "Mundra-side", unlocode: "INPRT", purpose: "disch", eu: false, ecaPort: false, wf: 0, qty: 46000, rate: 8000, terms: 1.0, turn: 12, extra: 0, da: 40000 },
  ];
  st.x = { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 };
  const out = estimate(st, { insurance: { hull_usd: 26e6, ap_table: AP } });
  assert.ok(out.war_risk && out.war_risk.lines.some((l) => l.zone === "red_sea"), "Suez routing crosses the Red Sea");
  assert.ok(out.input.x.warAp > 0, "the AP lands as a cost line");
  assert.ok(out.input.x.crewWar > 0, "crew war bonus is priced too");
  assert.equal(out.input.flags?.war_risk?.source, "assumed");

  const user = estimate({ ...st, x: { ...st.x, warAp: 111000 } }, { insurance: { hull_usd: 26e6, ap_table: AP } });
  assert.equal(user.input.x.warAp, 111000, "user-entered AP wins over the table");
});

test("a Good Hope routing prices no Red Sea premium (the avoidance comparison is real)", () => {
  const st = alicia() as EstimateInput;
  st.rows = [
    { port: "Santos", unlocode: "BRSSZ", purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
    { port: "Rotterdam", unlocode: "NLRTM", purpose: "disch", eu: true, ecaPort: true, wf: 0, qty: 46000, rate: 8000, terms: 1.0, turn: 12, extra: 0, da: 40000 },
  ];
  const out = estimate(st, { insurance: { hull_usd: 26e6, ap_table: AP } });
  assert.ok(!out.war_risk || out.war_risk.total_usd === 0, "Atlantic lanes carry no JWC premium");
});
