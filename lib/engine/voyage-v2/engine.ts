/**
 * voyage-v2 engine core — deterministic steps S1–S13 (Voyage-Estimator-Spec §3).
 * Each step is a pure function; the run log is the audit trail.
 *
 * Ported from the desk-parity prototype (navore-web/tct.html). Comments quote
 * the reasoning where a number could be mistaken for a bug.
 */

import { MONTH_DAYS } from "./types";
import type {
  CashResult,
  EstimateInput,
  IntakeResult,
  ModeResults,
  PriceResult,
  RunResult,
  SpeedPair,
  SweepPoint,
} from "./types";

export function isPortOfCall(r: { purpose: string }): boolean {
  return r.purpose === "load" || r.purpose === "disch";
}

/**
 * EU MRV (Reg. 2015/757): a stop made solely to bunker, transit a canal or wait
 * is NOT a port of call. The voyage — and therefore the ETS/FuelEU scope — runs
 * from the last cargo port to the next one, straight through those stops.
 * Returns the per-row scope factor: 1 intra-EU, 0.5 one EU end, 0 neither.
 */
export function voyageScopes(rows: { purpose: string; eu: boolean }[]): number[] {
  const s: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    let from: boolean | null = null;
    let to: boolean | null = null;
    for (let j = i - 1; j >= 0; j--) if (isPortOfCall(rows[j])) { from = rows[j].eu; break; }
    if (from === null) from = rows[0].eu; // voyage origin
    for (let j = i; j < rows.length; j++) if (isPortOfCall(rows[j])) { to = rows[j].eu; break; }
    if (to === null) to = rows[rows.length - 1].eu;
    s.push(from && to ? 1 : from || to ? 0.5 : 0);
  }
  return s;
}

/** S3–S5: sea time, port time, fuel per grade — one mode = one speed/consumption pair. */
export function runMode(st: EstimateInput, sp: SpeedPair): RunResult {
  const rows = st.rows;
  let ob = 0;
  let firstLoad = -1;
  for (let j = 0; j < rows.length; j++) if (rows[j].purpose === "load") { firstLoad = j; break; }
  const aps = st.meta.dely === "aps";
  const R: RunResult = {
    legs: [], seaD: 0, portD: 0, ownD: 0, fo: 0, mgo: 0, ownFo: 0, ownMgo: 0,
    da: 0, ownDa: 0, co2: 0, mj: 0, workD: 0, idleD: 0, cargo: 0, blDay: 0, days: 0,
  };
  const SCOPE = voyageScopes(rows);
  let cclock = 0; // the charterer's clock: it does not run during owners' ballast under APS delivery

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const legOwner = aps && firstLoad >= 0 && i <= firstLoad;
    const portOwner = aps && firstLoad >= 0 && i < firstLoad;
    const laden = ob > 0.0001;
    const kn = laden ? sp.ladKn : sp.balKn;
    const cons = laden ? sp.ladFo : sp.balFo;
    const nm = r.nm ?? 0;
    let d = 0;
    let dEca = 0;
    if (nm > 0 && kn > 0) {
      // wf is a margin, never a time machine: cap the factor at zero so a
      // garbage weather input cannot produce negative sea days.
      const wfc = Math.max(1 + r.wf / 100, 0);
      d = nm / (kn * 24) * wfc;
      dEca = Math.min(r.eca ?? 0, nm) / (kn * 24) * wfc;
    }
    const lFo = (d - dEca) * cons;
    const lMgo = dEca * cons + d * st.m.lsgoSea;
    const work = isPortOfCall(r) && r.rate > 0 ? (r.qty / r.rate) * r.terms : 0;
    const idle = r.turn / 24 + r.extra;
    const pd = work + idle;
    let pFo = work * st.m.portWorkFo + idle * st.m.portIdleFo;
    let pMgo = pd * st.m.lsgoPort;
    if (r.ecaPort) { pMgo += pFo; pFo = 0; }
    const legScope = i === 0 ? 0 : SCOPE[i];
    const portScope = r.eu ? 1 : 0; // at berth in an EU port is always 100%
    if (!legOwner) {
      R.seaD += d; R.fo += lFo; R.mgo += lMgo;
      R.co2 += (lFo * 3.114 + lMgo * 3.206) * legScope;
      R.mj += (lFo * 40500 + lMgo * 42700) * legScope;
    } else {
      R.ownD += d; R.ownFo += lFo; R.ownMgo += lMgo;
    }
    if (!portOwner) {
      R.portD += pd; R.workD += work; R.idleD += idle; R.fo += pFo; R.mgo += pMgo; R.da += r.da;
      R.co2 += (pFo * 3.114 + pMgo * 3.206) * portScope;
      R.mj += (pFo * 40500 + pMgo * 42700) * portScope;
    } else {
      R.ownD += pd; R.ownFo += pFo; R.ownMgo += pMgo; R.ownDa += r.da;
    }
    if (!legOwner) cclock += d;
    if (!portOwner) cclock += pd;
    if (r.purpose === "load") { ob += r.qty; R.cargo += r.qty; R.blDay = cclock; }
    if (r.purpose === "disch") ob -= r.qty;
    R.legs.push({
      i, d, dEca, pd, work, idle, laden, kn,
      fo: lFo + pFo, mgo: lMgo + pMgo, owner: legOwner, portOwner, day: cclock,
    });
  }
  R.days = R.seaD + R.portD;
  return R;
}

/** S6–S12: full P&L for one mode. */
export function price(st: EstimateInput, R: RunResult): PriceResult {
  const o = {} as PriceResult;
  o.days = R.days; o.seaD = R.seaD; o.portD = R.portD; o.ownD = R.ownD;
  o.fo = R.fo; o.mgo = R.mgo;
  o.bunkers = R.fo * st.b.pFo + R.mgo * st.b.pMgo;
  o.das = R.da;
  o.transit = st.x.canal;
  o.security = st.x.warAp + st.x.crewWar + st.x.guards + st.x.otherSec;
  o.ets = R.co2 * st.e.uplift * st.e.eua * st.e.eurUsd;
  const deficit = Math.max(0, st.e.ghgi - st.e.ghgTarget) * R.mj;
  /* FuelEU is an annual, poolable obligation; a desk that pools or banks pays
     less than the headline penalty. Default pool 0 — we do not assume your pool. */
  o.fueleu = st.e.ghgi > 0 ? (deficit / (st.e.ghgi * 41000)) * 2400 * st.e.eurUsd * (1 - (st.e.fuelEuPool || 0) / 100) : 0;
  o.co2 = R.co2 * st.e.uplift;
  o.opex = st.t.insDay * R.days + st.t.wxr + st.t.misc;
  o.voyage = o.bunkers + o.das + o.transit + o.security + o.ets + o.fueleu + o.opex;
  /* Per-mt economics are earned on the LOADED cargo, never the asked-for
     number: when the ask exceeds what she lifts (over_intake), gross, all-in
     and breakeven must divide by the effective intake. Live proof (MV ELIAS,
     Tuapse→Alexandria): requested 30,000 vs stowage-bound 25,346 → beFreight
     read $26.52/mt against a true $31.39/mt, and fixing at 26.52 lost $120k.
     ik.max > 0 guards degenerate inputs (no particulars → max 0) — those keep
     the commercial qty rather than zeroing the whole P&L. */
  const ik = intake(st);
  const qty = ik.max > 0 ? Math.min(st.c.qty, ik.max) : st.c.qty;
  o.loadedQty = qty;
  o.gross = st.c.basis === "lumpsum" ? st.c.lumpsum : qty * st.c.freight;
  o.commPct = (st.c.addcom + st.c.brokerage + st.c.ftax) / 100;
  o.net = o.gross * (1 - o.commPct);
  const ac = 1 - st.t.acHire / 100;
  o.hireGross = st.t.hire * R.days + st.t.bonus;
  o.hire = o.hireGross * ac + (st.t.cve / MONTH_DAYS) * R.days + st.t.ilohc + st.t.surveys;
  o.result = o.net - o.voyage - o.hire;
  o.tce = R.days > 0 ? (o.net - o.voyage) / R.days : 0;
  o.perDay = R.days > 0 ? o.result / R.days : 0;
  o.allIn = qty > 0 ? (o.voyage + o.hire) / qty : 0;
  /* charterer breakeven: the MAX hire worth paying (§2.6b). acHire=100%
     leaves nothing to divide by — the breakevens are null, not Infinity. */
  const fixed = (st.t.cve / MONTH_DAYS) * R.days + st.t.ilohc + st.t.surveys + st.t.bonus * ac;
  const acOk = ac > 1e-9;
  o.beHire = R.days > 0 && acOk ? (o.net - o.voyage - fixed) / (R.days * ac) : null;
  o.beFreight = qty > 0 && o.commPct < 1 ? (o.voyage + o.hire) / (qty * (1 - o.commPct)) : 0;
  /* owner side: the MIN hire acceptable vs next-best employment (§2.6b) */
  o.ownBallast = R.ownFo * st.b.pFo + R.ownMgo * st.b.pMgo + R.ownDa;
  o.ownDays = R.days + R.ownD;
  o.ownEarn = o.hireGross * ac;
  o.ownNet = o.ownEarn - st.t.opexOwner * o.ownDays - o.ownBallast;
  o.ownTce = o.ownDays > 0 ? (o.ownEarn - o.ownBallast) / o.ownDays : 0;
  /* next-best is quoted as a TCE — a gross daily equivalent, opex sits on both
     sides and cancels. Adding opex here would double-count it. */
  o.minHire = R.days > 0 && acOk ? (st.t.altTce * o.ownDays + o.ownBallast - st.t.bonus * ac) / (R.days * ac) : null;
  o.window = o.beHire != null && o.minHire != null ? o.beHire - o.minHire : null;
  return o;
}

/** S10/S11: the eco-vs-full verdict is a first-class output. */
export function modes(st: EstimateInput): ModeResults {
  const F = price(st, runMode(st, { balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF }));
  const E = price(st, runMode(st, { balKn: st.m.balKnE, balFo: st.m.balFoE, ladKn: st.m.ladKnE, ladFo: st.m.ladFoE }));
  return { F, E, best: E.result >= F.result ? "E" : "F" };
}

/** S2 intake — §2.2: draft/TPC deduction, salinity/DWA, bunkers+FW+constants, grain volume. */
export function intake(st: EstimateInput): IntakeResult {
  const v = st.v;
  const density = v.waterDensity != null && v.waterDensity > 0 ? v.waterDensity : 1.025;
  const dwtSalt = v.dwt - Math.max(0, v.draftDes - v.draftAllow) * v.tpc * 100;
  // DWA: in lighter water the same draft mark displaces less — never load the
  // salt-water figure into a brackish restricting port (spec §2.2).
  const dwtAtDraft = Math.max(0, dwtSalt * (density / 1.025));
  const avail = Math.max(0, dwtAtDraft - v.rob - v.fw - v.constants);
  const vol = v.sf > 0 ? v.grain / v.sf : Infinity; // grain cbft / SF cft-per-mt
  const max = Math.min(avail, vol);
  return {
    max, avail, vol, dwtAtDraft,
    binding: avail < vol ? `deadweight at ${v.draftAllow.toFixed(2)} m draft` : "grain volume / stowage factor",
    requested: st.c.qty,
    over_intake: st.c.qty > max,
    water_density: density,
    density_note: density < 1.025 ? `DWA applied at ${density} t/m³ (assumed dock water)` : null,
  };
}

/**
 * The vessel quotes two (speed, consumption) points per condition, so the curve
 * is fitted through both rather than assumed — otherwise the sweep disagrees
 * with the eco run it is supposed to be compared against (S13 cubic-law caveat).
 */
export function fitExp(k1: number, c1: number, k2: number, c2: number): number {
  if (!(k1 > 0 && k2 > 0 && c1 > 0 && c2 > 0) || Math.abs(k1 - k2) < 1e-9) return 2.6;
  const e = Math.log(c1 / c2) / Math.log(k1 / k2);
  return isFinite(e) && e > 0.5 && e < 6 ? e : 2.6;
}

export function exps(st: EstimateInput): { bal: number; lad: number } {
  if (!st.m.expAuto) return { bal: st.m.curveExp, lad: st.m.curveExp }; // user override
  return {
    bal: fitExp(st.m.balKnF, st.m.balFoF, st.m.balKnE, st.m.balFoE),
    lad: fitExp(st.m.ladKnF, st.m.ladFoF, st.m.ladKnE, st.m.ladFoE),
  };
}

/** S13 optimal-speed sweep — the charterer's lever. */
export function sweep(st: EstimateInput): { pts: SweepPoint[]; best: SweepPoint; capped_by_epl: boolean } {
  const E = exps(st);
  const out: SweepPoint[] = [];
  const base = st.m.ladKnF;
  const bb = st.m.balKnF;
  const off = bb - base;
  // EPL/SPL cap (spec S13, 2026): a "full speed" above the warranted maximum
  // is not attainable and must not be estimated.
  const knMax = st.v.epl_kn_max != null && st.v.epl_kn_max > 0 ? Math.min(15, st.v.epl_kn_max) : 15;
  const capped_by_epl = knMax < Math.min(15, base);
  for (let kn = 9.5; kn <= knMax + 1e-9; kn += 0.25) {
    const bk = kn + off;
    const sp: SpeedPair = {
      balKn: bk,
      balFo: st.m.balFoF * Math.pow(bk / bb, E.bal),
      ladKn: kn,
      ladFo: st.m.ladFoF * Math.pow(kn / base, E.lad),
    };
    if (sp.balKn <= 4) continue;
    const p = price(st, runMode(st, sp));
    out.push({ kn, result: p.result, tce: p.tce, days: p.days });
  }
  let bestI = 0;
  for (let i = 1; i < out.length; i++) if (out[i].result > out[bestI].result) bestI = i;
  return { pts: out, best: out[bestI], capped_by_epl };
}

/**
 * Voyage carbon intensity vs the vessel's CII plan (spec S13, 2026).
 * attained = voyage CO2 (g) / (dwt × nm); boundaries from the IMO bulk-carrier
 * formula required = a·capacity^(-c) with 2026 z-reduction, rated on the IMO
 * d-ratios. Documented approximation, flagged assumed — the desk's CII plan
 * number replaces it.
 */
export interface CiiResult {
  attained_g_tnm: number;
  required_g_tnm: number;
  band: "A" | "B" | "C" | "D" | "E";
  degrades_required: boolean | null;
  note: string;
}

const CII_A = 4745;
const CII_C = 0.622;
const CII_Z_2026 = 0.89; // 2026 reduction factor (11% below 2019 reference)
const D_RATIOS = [0.83, 0.94, 1.06, 1.18];

export function ciiScore(st: EstimateInput, R: RunResult): CiiResult | null {
  const nm = R.legs.reduce((a, l) => a + l.d * 24 * l.kn, 0);
  if (!(nm > 0) || !(st.v.dwt > 0)) return null;
  // CII is total-fuel CO2, NOT the ETS-scoped share (R.co2) — different metrics.
  const co2_g = (R.fo * 3.114 + R.mgo * 3.206) * 1_000_000;
  const attained = co2_g / (st.v.dwt * nm);
  const required = CII_A * Math.pow(st.v.dwt, -CII_C) * CII_Z_2026;
  const band: CiiResult["band"] =
    attained <= required * D_RATIOS[0] ? "A"
    : attained <= required * D_RATIOS[1] ? "B"
    : attained <= required * D_RATIOS[2] ? "C"
    : attained <= required * D_RATIOS[3] ? "D"
    : "E";
  const BAND_RANK = { A: 0, B: 1, C: 2, D: 3, E: 4 } as const;
  const degrades = st.v.cii_required_band != null ? BAND_RANK[band] > BAND_RANK[st.v.cii_required_band] : null;
  return {
    attained_g_tnm: Math.round(attained * 1000) / 1000,
    required_g_tnm: Math.round(required * 1000) / 1000,
    band,
    degrades_required: degrades,
    note:
      (degrades === true
        ? `voyage rates ${band}, outside the required ${st.v.cii_required_band} band — BIMCO CII clauses let parties adjust speed for compliance; the sweep's constrained alternative applies`
        : `attained vs required CII (IMO bulk-carrier formula, 2026 z-factor — approximation, flagged assumed)`),
  };
}

/**
 * Sensitivity grid (spec §3, always computed): TCE across freight ±10% ×
 * bunker ±15%, best mode per cell. This is what powers the signals-engine
 * stance ("waiting is priced") with exact numbers.
 */
export function sensitivityGrid(
  st: EstimateInput,
  opts: { freightSteps?: number[]; bunkerSteps?: number[] } = {},
): { freightPct: number[]; bunkerPct: number[]; tce: number[][] } {
  const freightPct = opts.freightSteps ?? [-10, -5, 0, 5, 10];
  const bunkerPct = opts.bunkerSteps ?? [-15, -7.5, 0, 7.5, 15];
  const tce = freightPct.map((fp) =>
    bunkerPct.map((bp) => {
      const variant: EstimateInput = {
        ...st,
        c: st.c.basis === "lumpsum"
          ? { ...st.c, lumpsum: st.c.lumpsum * (1 + fp / 100) }
          : { ...st.c, freight: st.c.freight * (1 + fp / 100) },
        b: { pFo: st.b.pFo * (1 + bp / 100), pMgo: st.b.pMgo * (1 + bp / 100) },
      };
      const m = modes(variant);
      return m[m.best].tce;
    }),
  );
  return { freightPct, bunkerPct, tce };
}

/** S12 cash ledger — dated expenses vs freight receipt, max exposure. */
export function cash(st: EstimateInput, R: RunResult, o: PriceResult): CashResult {  const ev: { d: number; v: number }[] = [];
  const ac = 1 - st.t.acHire / 100;
  ev.push({ d: 0, v: -(st.t.hire * 15 * ac + st.t.bonus * ac) });
  let paid = 15;
  for (let i = 15; i < R.days; i += 15) {
    const inc = Math.min(15, R.days - i);
    ev.push({ d: i, v: -st.t.hire * inc * ac });
    paid += inc;
  }
  /* a trip shorter than the prepay period gets the balance back on redelivery */
  if (paid > R.days + 1e-9) ev.push({ d: R.days, v: st.t.hire * (paid - R.days) * ac });
  /* Bunkers on delivery are bought from owners and sold back at redelivery.
     To hand the ship back with the same ROB you must replace everything you
     burned, so the stem is the full consumption — BOD and its refund cancel. */
  const bod = st.v.rob * st.b.pFo;
  ev.push({ d: 0, v: -bod });
  const stem = R.legs[0] ? R.legs[0].day : 0;
  ev.push({ d: Math.max(1, stem), v: -o.bunkers });
  for (let i = 0; i < st.rows.length; i++) {
    const lg = R.legs[i];
    // da !== 0: a rebate (negative DA) is cash too — it must hit the ledger
    // exactly the way it hits the P&L, or the two never reconcile.
    if (st.rows[i].da !== 0 && !(lg && lg.portOwner)) {
      ev.push({ d: lg ? lg.day : 0, v: -st.rows[i].da }); // owners' calls, owners' bill
    }
  }
  if (o.transit + o.security > 0) ev.push({ d: R.blDay, v: -(o.transit + o.security) });
  /* running costs the P&L books but the ledger used to forget */
  ev.push({ d: R.days / 2, v: -((st.t.cve / MONTH_DAYS) * R.days + st.t.ilohc + st.t.surveys + o.opex) });
  ev.push({ d: R.blDay + st.t.bankDays, v: (o.net * st.t.recvPct) / 100 });
  ev.push({ d: R.days + 30, v: (o.net * (1 - st.t.recvPct / 100)) + bod });
  ev.push({ d: R.days + 45, v: -(o.ets + o.fueleu) });
  ev.sort((a, b) => a.d - b.d);
  let cum = 0;
  let peak = 0;
  let peakD = 0;
  const pts: { d: number; v: number }[] = [];
  for (const e of ev) {
    cum += e.v;
    pts.push({ d: e.d, v: cum });
    if (cum < peak) { peak = cum; peakD = e.d; }
  }
  return { pts, peak, peakD, end: cum };
}
