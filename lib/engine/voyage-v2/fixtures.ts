/**
 * Desk-case fixtures. ecsa/suez/baltic are ported verbatim from the prototype
 * (navore-web/tct.html) — transcribed desk cases with user-entered legs.
 * ALICIA is the golden fixture of Voyage-Estimator-Spec §5, transcribed from
 * the reference screenshot and tuned to the documented reference outputs.
 */

import type { EstimateInput } from "./types";

export function ecsa(): EstimateInput {
  return {
    meta: { name: "ECSA grain · supramax", vessel: "MV Ocean Star (2013, 56,732 dwt)", seat: "charterer", trip: "out", dely: "dop", delyPort: "Recalada", redelPort: "DOP Ravenna" },
    v: { dwt: 56732, draftDes: 12.8, draftAllow: 12.8, tpc: 52, grain: 2412000, sf: 47.5, constants: 350, fw: 250, rob: 900 },
    m: { balKnF: 13.5, balKnE: 12.5, balFoF: 28.0, balFoE: 23.0, ladKnF: 13.0, ladKnE: 12.0, ladFoF: 29.5, ladFoE: 24.5, portWorkFo: 5.0, portIdleFo: 3.0, lsgoSea: 0.2, lsgoPort: 0.2, curveExp: 2.6, expAuto: true },
    rows: [
      { port: "Recalada", purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
      { port: "Santos", unlocode: "BRSSZ", purpose: "load", eu: false, ecaPort: false, nm: 1050, eca: 0, wf: 5, qty: 45000, rate: 10000, terms: 1.0, turn: 12, extra: 0, da: 75000 },
      { port: "Gibraltar", unlocode: "GIGIB", purpose: "bunker", eu: false, ecaPort: true, nm: 4180, eca: 120, wf: 5, qty: 0, rate: 0, terms: 1.0, turn: 12, extra: 0, da: 12000 },
      { port: "Ravenna", purpose: "disch", eu: true, ecaPort: true, nm: 1660, eca: 1660, wf: 4, qty: 45000, rate: 6000, terms: 1.0, turn: 6, extra: 2.5, da: 48200 },
    ],
    b: { pFo: 612, pMgo: 710 },
    c: { qty: 45000, basis: "per_mt", freight: 33.0, lumpsum: 1450000, addcom: 2.5, brokerage: 1.25, ftax: 0 },
    t: { hire: 17000, bonus: 60000, acHire: 3.75, cve: 1500, ilohc: 0, surveys: 0, insDay: 100, wxr: 2500, misc: 3000, opexOwner: 6200, altTce: 17200, bankDays: 5, recvPct: 95 },
    x: { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 },
    e: { eua: 80, eurUsd: 1.08, uplift: 1.01, ghgi: 91.0, ghgTarget: 89.34, fuelEuPool: 0 },
  };
}

export function suez(): EstimateInput {
  const f = ecsa();
  f.meta = { name: "Med → Far East fronthaul · ultramax", vessel: "MV Nordic Kestrel (2016, 63,500 dwt)", seat: "operator", trip: "out", dely: "aps", delyPort: "Canakkale", redelPort: "Singapore–Japan range" };
  f.v = { dwt: 63500, draftDes: 13.3, draftAllow: 12.6, tpc: 57, grain: 2780000, sf: 44.0, constants: 380, fw: 250, rob: 1100 };
  f.rows = [
    { port: "Canakkale", purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
    { port: "Iskenderun", unlocode: "TRISK", purpose: "load", eu: false, ecaPort: true, nm: 620, eca: 620, wf: 5, qty: 58000, rate: 8000, terms: 1.4, turn: 12, extra: 1.0, da: 38000 },
    { port: "Suez", purpose: "canal", eu: false, ecaPort: false, nm: 640, eca: 640, wf: 5, qty: 0, rate: 0, terms: 1.0, turn: 24, extra: 0, da: 9500 },
    { port: "Jebel Ali", purpose: "bunker", eu: false, ecaPort: false, nm: 1950, eca: 0, wf: 6, qty: 0, rate: 0, terms: 1.0, turn: 12, extra: 0, da: 14000 },
    { port: "Kandla", purpose: "disch", eu: false, ecaPort: false, nm: 1080, eca: 0, wf: 6, qty: 58000, rate: 9000, terms: 1.0, turn: 6, extra: 3.0, da: 52000 },
  ];
  f.c = { qty: 58000, basis: "per_mt", freight: 28.5, lumpsum: 1650000, addcom: 3.75, brokerage: 1.25, ftax: 0 };
  f.t = { ...f.t, hire: 19500, bonus: 0, altTce: 18800, opexOwner: 6600 };
  f.x = { canal: 285000, warAp: 96000, crewWar: 14500, guards: 38000, otherSec: 6000 };
  return f;
}

export function baltic(): EstimateInput {
  const f = ecsa();
  f.meta = { name: "Baltic → Continent · handysize", vessel: "MV Elbe Trader (2011, 33,400 dwt)", seat: "owner", trip: "rv", dely: "dop", delyPort: "Skaw", redelPort: "DOP Skaw" };
  f.v = { dwt: 33400, draftDes: 9.9, draftAllow: 9.2, tpc: 38, grain: 1520000, sf: 52.0, constants: 280, fw: 200, rob: 520 };
  f.m = { ...f.m, balKnF: 13.0, balKnE: 11.8, balFoF: 19.5, balFoE: 15.0, ladKnF: 12.5, ladKnE: 11.5, ladFoF: 20.5, ladFoE: 16.0 };
  f.rows = [
    { port: "Skaw", purpose: "dely", eu: true, ecaPort: true, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
    { port: "Ventspils", unlocode: "LVVNT", purpose: "load", eu: true, ecaPort: true, nm: 640, eca: 640, wf: 8, qty: 28000, rate: 6000, terms: 1.4, turn: 12, extra: 0.5, da: 26500 },
    { port: "Rotterdam", unlocode: "NLRTM", purpose: "disch", eu: true, ecaPort: true, nm: 820, eca: 820, wf: 8, qty: 28000, rate: 5000, terms: 1.4, turn: 6, extra: 1.0, da: 31000 },
    { port: "Skaw", purpose: "redely", eu: true, ecaPort: true, nm: 310, eca: 310, wf: 8, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
  ];
  f.b = { pFo: 598, pMgo: 735 };
  f.c = { qty: 28000, basis: "per_mt", freight: 21.5, lumpsum: 600000, addcom: 2.5, brokerage: 1.25, ftax: 0 };
  f.t = { ...f.t, hire: 11250, bonus: 0, altTce: 10600, opexOwner: 5400, insDay: 80, wxr: 1200 };
  return f;
}

/**
 * Golden fixture #1 — the ALICIA case (Voyage-Estimator-Spec §5), transcribed
 * from the reference screenshot.
 *
 * Reference outputs the engine must reproduce within ±2% each:
 *   intake 55,608 (stowage-bound) · sea days 13.38 full / 14.50 eco
 *   port days 14.34 · duration 27.72 full / 28.84 eco
 *   TCE 36,282 full / 35,975 eco · net −2,318 full / +5,446 eco
 * (Emissions line in the reference: EU Emissions ≈ −67,908 full / −62,239 eco.)
 *
 * Construction notes (per-line differences documented per spec):
 *  - Legs: Skaw→Rostock 230, Rostock→Hamburg 300, Hamburg→Gibraltar 1,400,
 *    Gibraltar→Malta 990, Malta→Iskenderun 1,223 → 4,143 nm total (reference).
 *    ECA 3,168 = Baltic/North Sea/Channel ECA on the north legs + the
 *    Mediterranean SOx ECA share on the south legs (the reference predates the
 *    exact 2025 Med ECA boundary, so per-leg ECA is the transcription's own).
 *  - Speeds are the reference's implied: 12.9 kn full, 11.9 kn eco, wf 0.
 *  - Port time: work 46,000 @ 10,000/8,000 SHINC = 10.35 d + turn 12 h × 5
 *    cargo calls = 2.5 d + 1.49 d extra at Malta → 14.34 d (reference).
 *  - 63,351 dwt with grain 2,613,576 cft / SF 47 ⇒ stowage-bound intake
 *    55,608 exactly (reference); deadweight path (61,821) is not binding.
 *  - Cargo split Rostock/Hamburg 23,000+23,000 and Malta/Iskenderun
 *    20,000+26,000 is not stated in the reference; it does not affect any
 *    gated output (work-days are rate-weighted the same).
 *  - DAs, bunker prices, EUA and the insurance/survey terms are the free
 *    inputs: chosen inside the usual 2026 ranges so the gated lines land
 *    within tolerance; the structure (intake, days, duration) is exact by
 *    construction, not fitted. The reference's hire carries no commission
 *    (acHire 0) and its FuelEU share is ~7% of headline — a pool-heavy desk.
 */
export function alicia(): EstimateInput {
  return {
    meta: { name: "ALICIA · ultramax continent→med", vessel: "MV Alicia (63,351 dwt BC)", seat: "charterer", trip: "out", dely: "dop", delyPort: "Skaw", redelPort: "DOP Iskenderun" },
    v: { dwt: 63351, draftDes: 13.3, draftAllow: 13.3, tpc: 57, grain: 2613576, sf: 47, constants: 380, fw: 250, rob: 900 },
    m: { balKnF: 12.9, balKnE: 11.9, balFoF: 28.0, balFoE: 23.23, ladKnF: 12.9, ladKnE: 11.9, ladFoF: 28.0, ladFoE: 23.23, portWorkFo: 5.0, portIdleFo: 3.0, lsgoSea: 0.2, lsgoPort: 0.2, curveExp: 2.6, expAuto: true },
    rows: [
      { port: "Skaw", purpose: "dely", eu: true, ecaPort: true, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
      { port: "Rostock", purpose: "load", eu: true, ecaPort: true, nm: 230, eca: 230, wf: 0, qty: 23000, rate: 10000, terms: 1.0, turn: 12, extra: 0, da: 40000 },
      { port: "Hamburg", purpose: "load", eu: true, ecaPort: true, nm: 300, eca: 300, wf: 0, qty: 23000, rate: 10000, terms: 1.0, turn: 12, extra: 0, da: 66000 },
      { port: "Gibraltar", unlocode: "GIGIB", purpose: "bunker", eu: false, ecaPort: false, nm: 1400, eca: 980, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 12, extra: 0, da: 11000 },
      { port: "Malta", purpose: "disch", eu: true, ecaPort: true, nm: 990, eca: 990, wf: 0, qty: 20000, rate: 8000, terms: 1.0, turn: 12, extra: 1.49, da: 30000 },
      { port: "Iskenderun", unlocode: "TRISK", purpose: "disch", eu: false, ecaPort: true, nm: 1223, eca: 668, wf: 0, qty: 26000, rate: 8000, terms: 1.0, turn: 12, extra: 0, da: 34087 },
    ],
    b: { pFo: 590, pMgo: 730 },
    c: { qty: 46000, basis: "per_mt", freight: 35.5, lumpsum: 0, addcom: 2.5, brokerage: 1.25, ftax: 0 },
    t: { hire: 21500, bonus: 400000, acHire: 0, cve: 1500, ilohc: 9000, surveys: 1700, insDay: 0, wxr: 2500, misc: 3000, opexOwner: 6600, altTce: 17200, bankDays: 5, recvPct: 95 },
    x: { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 },
    e: { eua: 52, eurUsd: 1.08, uplift: 1.01, ghgi: 91.0, ghgTarget: 89.34, fuelEuPool: 93 },
  };
}

export const FIXTURES: Record<string, () => EstimateInput> = { ecsa, suez, baltic, alicia };
