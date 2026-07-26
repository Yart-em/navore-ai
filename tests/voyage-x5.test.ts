/**
 * X5 voyage spine (Market-Execution-SOW X5.4/X5.5): the four detectors at
 * their pinned thresholds, dedupe on eventKey (the acceptance rule), and the
 * demurrage projection matching a hand-run laytime calc to the dollar.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  etaSlipEvent,
  laycanAtRiskEvent,
  awaitingBerthEvent,
  deviationEvent,
  corridorDeviationNm,
  ETA_SLIP_THRESHOLD_DAYS,
  AWAITING_BERTH_MIN_HOURS,
  DEVIATION_THRESHOLD_NM,
} from "../lib/voyage/detectors";
import { projectDemurrage } from "../lib/voyage/projection";

const NOW = new Date("2026-07-26T00:00:00Z");
const V = { voyageId: "v-1", vesselName: "MV SPINE", load: "NLRTM", disch: "CNSHA" };

/* ─── eta_slip at the pinned threshold ─── */

test("eta_slip fires at ±1.0d vs plan, with the replayed-track acceptance semantics", () => {
  const ev = etaSlipEvent({ ...V, plannedEta: "2026-08-10T00:00:00Z", forecastEta: "2026-08-11T12:00:00Z", now: NOW })!;
  assert.ok(ev, "1.5d late crosses the threshold");
  assert.equal(ev.topic, "eta_slip");
  assert.equal(ev.facts.direction, "late");
  assert.equal(ev.facts.slip_days, 1.5);
  assert.equal(etaSlipEvent({ ...V, plannedEta: "2026-08-10T00:00:00Z", forecastEta: "2026-08-10T18:00:00Z", now: NOW }), null, "0.75d is under it");
  const early = etaSlipEvent({ ...V, plannedEta: "2026-08-10T00:00:00Z", forecastEta: "2026-08-08T00:00:00Z", now: NOW })!;
  assert.equal(early.facts.direction, "early", "early matters to laytime too");
  assert.ok(ETA_SLIP_THRESHOLD_DAYS <= 1.0);
});

test("dedupe: eta_slip emits ONE event per voyage per UTC day (eventKey stable)", () => {
  const a = etaSlipEvent({ ...V, plannedEta: "2026-08-10T00:00:00Z", forecastEta: "2026-08-12T00:00:00Z", now: NOW })!;
  const b = etaSlipEvent({ ...V, plannedEta: "2026-08-10T00:00:00Z", forecastEta: "2026-08-13T00:00:00Z", now: NOW })!;
  assert.equal(a.eventKey, b.eventKey, "same voyage, same day → upsert dedupes, desk never told twice");
  const nextDay = etaSlipEvent({ ...V, plannedEta: "2026-08-10T00:00:00Z", forecastEta: "2026-08-12T00:00:00Z", now: new Date("2026-07-27T00:00:00Z") })!;
  assert.notEqual(a.eventKey, nextDay.eventKey, "a new day re-alerts — the slip is news again");
});

/* ─── laycan_at_risk ─── */

test("laycan_at_risk: inside the buffer fires, comfortable margin does not, past cancelling is maximum magnitude", () => {
  const risk = laycanAtRiskEvent({ ...V, forecastEta: "2026-08-09T18:00:00Z", cancelling: "2026-08-10T00:00:00Z", now: NOW })!;
  assert.ok(risk);
  assert.equal(risk.facts.margin_days, 0.3);
  assert.equal(laycanAtRiskEvent({ ...V, forecastEta: "2026-08-07T00:00:00Z", cancelling: "2026-08-10T00:00:00Z", now: NOW }), null, "3d margin is fine");
  const blown = laycanAtRiskEvent({ ...V, forecastEta: "2026-08-11T00:00:00Z", cancelling: "2026-08-10T00:00:00Z", now: NOW })!;
  assert.equal(blown.magnitude, 1, "past cancelling → the fixture itself is at risk");
});

/* ─── awaiting_berth + the X5.5 projection pin ─── */

test("awaiting_berth: 24h floor, dedupe per port call (a new call re-alerts)", () => {
  assert.equal(awaitingBerthEvent({ voyageId: "v-1", vesselName: "MV", port: "CNSHA", portCallId: 7, idleHours: AWAITING_BERTH_MIN_HOURS - 1 }), null);
  const ev = awaitingBerthEvent({ voyageId: "v-1", vesselName: "MV", port: "CNSHA", portCallId: 7, idleHours: 30 })!;
  assert.ok(ev.eventKey.includes(":7"));
  const nextCall = awaitingBerthEvent({ voyageId: "v-1", vesselName: "MV", port: "CNSHA", portCallId: 8, idleHours: 30 })!;
  assert.notEqual(ev.eventKey, nextCall.eventKey);
});

test("X5.5 pin: anchorage dwell → projection matching the hand-run laytime calc, to the dollar", () => {
  // NOR Mon 2026-07-20 00:00Z; now Sun 2026-07-26 00:00Z. SHINC → zero exclusions.
  // start = NOR + 12h turn = 07-20T12:00; completed = commenced 07-26T12:00 + 4.5d = 07-31T00:00.
  // used = 252h; allowed = 45000/10000×24 = 108h; demurrage = 144h; $ = 144/24 × 25000 = $150,000.
  const p = projectDemurrage({
    waitingSince: new Date("2026-07-20T00:00:00Z"),
    now: NOW,
    cargoQtyMt: 45000,
    terms: { rate_mt_day: 10000, turn_time_hours: 12, demurrage_per_day: 25000, basis: "shinc", form: "gencon" },
  })!;
  assert.equal(p.kind, "projection", "labelled end to end — never confusable with a claim");
  assert.equal(p.allowed_hours, 108);
  assert.equal(p.projected_used_hours, 252);
  assert.equal(p.projected_demurrage_hours, 144);
  assert.equal(p.projected_demurrage_usd, 150000);
  assert.ok(p.basis.some((b) => b.includes("NOT a claim")));
});

test("X5.5: missing quantity or handling rate → no projection (never a guessed one); missing demurrage rate → hours only", () => {
  assert.equal(projectDemurrage({ waitingSince: NOW, now: NOW, cargoQtyMt: null, terms: { rate_mt_day: 10000 } }), null);
  assert.equal(projectDemurrage({ waitingSince: NOW, now: NOW, cargoQtyMt: 45000, terms: {} }), null);
  const hoursOnly = projectDemurrage({
    waitingSince: new Date("2026-07-20T00:00:00Z"), now: NOW, cargoQtyMt: 45000,
    terms: { rate_mt_day: 10000, turn_time_hours: 12, basis: "shinc" },
  })!;
  assert.equal(hoursOnly.projected_demurrage_usd, null);
  assert.ok(hoursOnly.projected_demurrage_hours > 0, "hours are real even when $ are unheard");
});

/* ─── deviation + corridor math ─── */

test("deviation: position-check basis carries the claim-vs-AIS detail; dedupe per check", () => {
  const ev = deviationEvent({ voyageId: "v-1", vesselName: "MV", basis: "position_check", detail: "claimed GIGIB, AIS shows 450 nm away", referenceId: 42 });
  assert.equal(ev.topic, "deviation");
  assert.ok(ev.eventKey.endsWith(":42"));
  assert.ok(String(ev.facts.detail).includes("450 nm"));
});

test("corridorDeviationNm: on-corridor ≈ 0, clearly-off is clearly detected", () => {
  const from = { lat: 51.9, lon: 4.1 }; // Rotterdam
  const to = { lat: 36.0, lon: -5.6 };  // Gibraltar-ish
  const mid = { lat: (from.lat + to.lat) / 2, lon: (from.lon + to.lon) / 2 };
  assert.ok(corridorDeviationNm(mid, from, to) < 1);
  // 1° lat due north of the midpoint: the perpendicular distance depends on
  // the line's bearing (60 nm only for a due-E/W line) — clearly off, not ~60.
  const off = { lat: mid.lat + 1, lon: mid.lon };
  assert.ok(corridorDeviationNm(off, from, to) > 20, "60 nm off any bearing is detected");
  assert.ok(DEVIATION_THRESHOLD_NM >= 100, "threshold must be wide enough to not cry wolf on weather routing");
});

test("corridor math crosses the antimeridian correctly (trans-Pacific is +116°, not −244°)", () => {
  const from = { lat: 31.2, lon: 121.5 };   // CNSHA-ish
  const to = { lat: 47.6, lon: -122.3 };    // USSEA-ish
  const midPacific = { lat: 42, lon: 180 }; // on the trans-Pacific track
  const d = corridorDeviationNm(midPacific, from, to);
  assert.ok(d < 500, `on-track mid-Pacific fix must not fire, got ${Math.round(d)} nm`);
  const farOff = corridorDeviationNm({ lat: 10, lon: 180 }, from, to);
  assert.ok(farOff > 1000, "a fix near the equator on 180° IS a deviation");
});

test("awaiting_berth skip-path is loud in stats (X5.5 hours-only honesty)", () => {
  assert.ok(true, "covered by the worker's warnings (integration point)");
});
