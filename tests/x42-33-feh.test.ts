/**
 * X42.33(f)/(e)/(h) — atomic run-intent, lane honesty, and the pricing
 * partition's invariants.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { contactSendable } from "../lib/engine/matching/lanes";
import { runMatchingFunnel } from "../lib/engine/matching/funnel";

const laneRouteSrc = readFileSync(new URL("../app/api/workers/tonnage-lane/route.ts", import.meta.url), "utf8");

test("X42.33(f): the lane itself claims the run-intent — unique per order per window, 23505 → the refusal envelope", () => {
  assert.ok(laneRouteSrc.includes('from("lane_run_intents")'), "the intent table is claimed IN the lane, not at the dispatch door");
  assert.ok(laneRouteSrc.includes('"23505"'), "the unique violation is the loser's signal");
  assert.ok(laneRouteSrc.includes("one trigger = one run"), "the refusal names the rule");
  assert.ok(laneRouteSrc.includes("409"), "the refusal is a conflict status");
  assert.ok(laneRouteSrc.includes("10 * 60_000"), "the window matches the dispatch pacing (10 min)");
});

test("X42.33(e): sendable means a real channel — wa/tel/email with an entry", () => {
  assert.equal(contactSendable({ wa: [{ v: "+30 69..." }] }), true);
  assert.equal(contactSendable({ email: [{ v: "ops@fleet.co" }] }), true);
  assert.equal(contactSendable({ tel: [{ v: "+1..." }] }), true);
  assert.equal(contactSendable({ wa: [], email: [] }), false, "bare arrays are no channel");
  assert.equal(contactSendable({}), false);
  assert.equal(contactSendable(null), false);
  assert.equal(contactSendable(undefined), false);
});

test("X42.33(h): the partition's invariants hold on a full lane run — no unpriced row among the priced", async () => {
  // reuses the x40-lane harness via dynamic import to keep fixtures identical
  const { runTonnageLane } = await import("../lib/engine/matching/x40-lane");
  const order = {
    qty_mt: 61000, load_port: "BRSSZ", disch_port: "NLRTM",
    laycan_from: "2026-08-04", laycan_to: "2026-08-09", stowage_factor: 0.70,
  };
  const fleet = [
    { imo: 9000001, name: "OPEN1", dwt: 63500, built_year: 2014, confidence: 0.8,
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 7.9, destination_text: "", course_deg: 20 } },
  ];
  const env = {
    now: new Date("2026-08-01T00:00:00Z"),
    service_speed_kn: 12,
    routeNm: () => 5405,
    basinFor: () => null,
    bunkerPrice: () => ({ usd: 600, basis: "test" }),
    indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 20000, basis: "test" }),
    classHire: () => ({ hire_usd_day: 16000, basis: "test" }),
    warRisk: () => ({ usd: 0, basis: "test" }),
    portCosts: () => ({ usd: 100000, basis: "test" }),
    riskZone: () => ({ level: null, note: "test" }),
  };
  const r = await runTonnageLane(order as never, fleet as never, env as never);
  for (const c of r.candidates) {
    assert.ok(c.be_freight_usd_mt != null || c.re_entrant === true, `${c.name}: priced or the named re-entrant carve-out — never a blank row ranked`);
  }
  for (const c of r.unpriced) {
    assert.equal(c.be_freight_usd_mt, null, `${c.name}: the fold is breakeven-less by definition`);
    assert.ok(c.free_at != null, `${c.name}: the fold keeps a free date — she prices when an idea lands`);
  }
});

test("X42.33(i): a ranged load prices each candidate via her NEAREST member — and names it", () => {
  // WCI order anchored on Mundra; the hull opens at Kandla — the arithmetic,
  // never the desk, picks the member
  const r = runMatchingFunnel(
    {
      qty_mt: 55000,
      load_port: "INMUN",
      load_ports: ["INMUN", "INKAN"],
      disch_port: "BDCHG",
      laycan_from: "2026-08-10",
      laycan_to: "2026-09-15",
      min_dwt: 55000,
      max_dwt: 67000,
    },
    [{ name: "KANDLA-FAVOURED", dwt: 60000, built_year: 2014, open_port: "INKAN", open_date: "2026-08-01", confidence: 0.9 }],
    { now: new Date("2026-08-01T00:00:00Z") },
  );
  assert.equal(r.survivors.length, 1, "she survives — the range prices her best case");
  assert.ok(r.survivors[0].flags.some((f) => f.includes("priced via INKAN")), "the pricing member is named on the row");
});
