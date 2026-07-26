/**
 * The funnel's commercial spine (Market-Execution-SOW X2.4/X2.5): intake
 * binding and required-freight ranking, computed with the REAL voyage-v2
 * engine — `intake()`, `runMode()`, `price()` are imported, never
 * re-implemented. A second copy of a money rule drifts; the copy that drifts
 * is the one that misprices a vessel.
 *
 * What the funnel adds is INPUT ADAPTATION, and it is honest about it:
 * candidates do not carry vessel particulars, so particulars come from the
 * desk-case presets (ecsa/suez/baltic — the same transcribed desk cases the
 * engine's own goldens use) and every adaptation lands in the `assumed`
 * ledger. The candidate's registry dwt overrides the preset when known
 * (sourced); an unknown dwt falls back to the preset's and says so. Leg
 * miles are resolved by the funnel from routing v1 and passed in — runMode
 * does not resolve them itself. Idle days before laycan_from (X2.3) are
 * priced INSIDE the engine as port idle at the load berth.
 *
 * Required freight = price().beFreight with hire set to the class TC: the
 * $/mt at which the voyage covers its costs AND the owner's next-best
 * employment — the charterer max / owner floor of §2.6b, one number, two
 * seats (X2.8).
 */

import { intake, runMode, price } from "@/lib/engine/voyage-v2/engine";
import type { EstimateInput, IntakeResult } from "@/lib/engine/voyage-v2/types";
import { ecsa, suez, baltic } from "@/lib/engine/voyage-v2/fixtures";
import type { CargoRequirement, TonnageCandidate } from "./funnel";

export interface MiniEstimate {
  intake: IntakeResult;
  /** Required freight to owner's breakeven at class TC, $/mt (§2.6b). */
  be_freight_usd_mt: number;
  voyage_days: number;
  voyage_cost_usd: number;
  /** Every adaptation this estimate rests on — the "assumed" ledger. */
  assumed: string[];
}

export type MiniCandidate = TonnageCandidate & {
  vessel_class?: string | null;
  idle_days?: number;
};

const CLASS_PRESET: Record<string, () => EstimateInput> = {
  supramax: ecsa,
  ultramax: suez,
  panamax: suez,   // closest transcribed desk case — flagged assumed
  kamsarmax: suez, // closest transcribed desk case — flagged assumed
  handysize: baltic,
};

/**
 * Build the mini-estimate input: preset particulars + candidate dwt + the
 * stem + the funnel's resolved leg miles. `legs.laden` is null only when the
 * requirement carries no discharge port — the caller skips TCE in that case
 * (a voyage without a discharge is not a voyage).
 */
export function buildMiniEstimateInput(
  candidate: MiniCandidate,
  req: CargoRequirement,
  openPortCode: string,
  legs: { ballast: number; laden: number },
  assumed: string[],
): EstimateInput {
  const cls = (candidate.vessel_class ?? "supramax").toLowerCase();
  const preset = (CLASS_PRESET[cls] ?? ecsa)();
  if (!CLASS_PRESET[cls]) assumed.push(`no desk-case preset for class "${cls}" — supramax particulars (assumed)`);
  if (CLASS_PRESET[cls] === suez && cls !== "ultramax") {
    assumed.push(`class "${cls}" priced on ultramax particulars (assumed)`);
  }

  const idleDays = candidate.idle_days ?? 0;
  const st: EstimateInput = {
    ...preset,
    meta: { ...preset.meta, name: `matching mini-estimate · ${candidate.name}`, dely: "dop" },
    v: {
      ...preset.v,
      dwt: candidate.dwt ?? preset.v.dwt,
      draftAllow: req.max_draft_m ?? preset.v.draftDes,
      // X2.4: no stowage factor on the requirement → volume unchecked (sf=0
      // makes the engine's own vol=Infinity path do the honest thing).
      sf: req.stowage_factor ?? 0,
    },
    rows: [
      { port: openPortCode, unlocode: openPortCode, purpose: "dely", eu: false, ecaPort: false, nm: 0, eca: 0, wf: 0, qty: 0, rate: 0, terms: 1.0, turn: 0, extra: 0, da: 0 },
      { port: req.load_port, unlocode: req.load_port, purpose: "load", eu: false, ecaPort: false, nm: legs.ballast, eca: 0, wf: 0, qty: req.qty_mt, rate: 10000, terms: 1.0, turn: 12, extra: idleDays, da: 50000 },
      { port: req.disch_port!, unlocode: req.disch_port!, purpose: "disch", eu: false, ecaPort: false, nm: legs.laden, eca: 0, wf: 0, qty: req.qty_mt, rate: 10000, terms: 1.0, turn: 12, extra: 0, da: 50000 },
    ],
    c: { ...preset.c, qty: req.qty_mt, freight: 0, lumpsum: 0 },
    // One-off deal items from the transcribed desk case are NOT part of a
    // generic class breakeven: ecsa's $60k bonus would inflate every supramax
    // (and unknown-class) be_freight by ~$1.3/mt for a cost that does not
    // exist (bug-bounty HIGH). hire stays the class TC.
    t: { ...preset.t, hire: preset.t.altTce, bonus: 0 },
    x: { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 },
  };
  if (candidate.dwt == null) assumed.push(`dwt unverified — class-typical ${preset.v.dwt} (assumed)`);
  if (req.max_draft_m == null) assumed.push("no draft restriction given — design draft (assumed)");
  if (req.stowage_factor == null) assumed.push("stowage volume unchecked — no SF on the requirement");
  if (idleDays > 0) assumed.push(`${idleDays} d idle before laycan priced at load-berth idle (X2.3)`);
  assumed.push("port DAs $50k flat, no war AP, no ECA fuel split, handling 10k mt/d, one-off deal items zeroed, class TC " + preset.t.altTce + " (assumed)");
  return st;
}

/**
 * The ranking number (X2.5): required freight to owner's breakeven at class
 * TC, via the real engine — ballast from the candidate's open position,
 * laden at the stem, idle priced.
 */
export function miniEstimate(st: EstimateInput, assumed: string[]): MiniEstimate {
  const ik = intake(st);
  const R = runMode(st, { balKn: st.m.balKnF, balFo: st.m.balFoF, ladKn: st.m.ladKnF, ladFo: st.m.ladFoF });
  const o = price(st, R);
  return {
    intake: ik,
    be_freight_usd_mt: Math.round(o.beFreight * 100) / 100,
    voyage_days: Math.round(o.days * 100) / 100,
    voyage_cost_usd: Math.round(o.voyage),
    assumed,
  };
}
