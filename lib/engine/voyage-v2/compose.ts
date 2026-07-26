/**
 * The full deterministic estimate: S1 route resolution → S2–S13.
 * Pure: same input ⇒ byte-identical output, version-stamped (spec §4, §7).
 */

import { ENGINE_VERSION } from "./types";
import type { EstimateInput } from "./types";
import { cash, ciiScore, intake, modes, runMode, sensitivityGrid, sweep } from "./engine";
import { resolveLegs } from "./route";
import type { ResolvedInput } from "./route";
import { priceCanal, type CanalPackage } from "./canal-tariffs";
import { priceWarRisk, type ApRow, type WarRiskResult } from "./insurance";
import { FxError, type FxRate } from "./fx";
export { FxError } from "./fx";

const CANAL_VIAS: Record<string, "suez" | "panama" | "kiel"> = { suez: "suez", panama: "panama", kiel: "kiel" };

/**
 * Price the canal package from the versioned tariff table when the resolved
 * route actually transits a canal and the user did NOT enter a package.
 * A user-entered x.canal always wins (user > tariff); the table is the honest
 * `assumed` default (E4).
 */
function applyCanalTariffs(st: ResolvedInput): { input: ResolvedInput; packages: CanalPackage[] } {
  const vias = new Set<string>();
  for (const leg of st.route.legs) for (const v of leg.via) vias.add(v);
  const packages: CanalPackage[] = [];
  for (const [via, canal] of Object.entries(CANAL_VIAS)) {
    if (vias.has(via)) packages.push(priceCanal(canal, { dwt: st.v.dwt }));
  }
  if (packages.length === 0 || st.x.canal > 0) return { input: st, packages: [] };
  const total = packages.reduce((a, p) => a + p.total_usd, 0);
  return {
    input: {
      ...st,
      x: { ...st.x, canal: total },
      flags: {
        ...(st.flags ?? {}),
        canal_package: {
          value: `${packages.map((p) => `${p.canal} $${p.total_usd.toLocaleString("en-US")}`).join(" + ")} (${packages[0].version})`,
          source: "assumed",
          note: "from the versioned tariff table — the agent's actuals replace it",
        },
      },
    },
    packages,
  };
}

/**
 * War-risk pricing (F8): when the caller passes an AP table and the route
 * crosses JWC areas, price the stack from actual sea-miles — unless the user
 * already entered war-risk lines (user > table, always).
 */
function applyWarRisk(
  st: ResolvedInput,
  insurance?: { hull_usd: number; ap_table: ApRow[]; crew_war_per_day?: number },
): { input: ResolvedInput; war_risk?: WarRiskResult } {
  if (!insurance || st.x.warAp > 0 || st.x.crewWar > 0) return { input: st };
  const wr = priceWarRisk(st.route.zone_miles, insurance.hull_usd, insurance.ap_table, {
    crewWarPerDay: insurance.crew_war_per_day,
    speedKn: st.m.ladKnF,
  });
  if (wr.total_usd === 0) return { input: st, war_risk: wr };
  return {
    input: {
      ...st,
      x: { ...st.x, warAp: wr.warAp_usd, crewWar: wr.crew_war_usd },
      flags: {
        ...(st.flags ?? {}),
        war_risk: {
          value: wr.note,
          source: "assumed",
          note: "AP priced from zone sea-miles — the desk's own quotes replace the baseline",
        },
      },
    },
    war_risk: wr,
  };
}

export function estimate(
  st: EstimateInput,
  opts?: {
    insurance?: { hull_usd: number; ap_table: ApRow[]; crew_war_per_day?: number };
    /** Dated FX rate for non-USD inputs (SOW F6). Required whenever st.fx_ccy ≠ USD. */
    fx?: FxRate;
  },
) {
  // F6 FX: money inputs are ccy-agnostic — the engine computes in the input
  // currency; USD equivalents of the headlines are derived with the DATED
  // rate and stamped. Missing rate = fail loud, never an invented one.
  const ccy = st.fx_ccy ?? "USD";
  let fxBlock: { currency: string; usd: Record<string, number>; rate: FxRate } | undefined;
  if (ccy !== "USD") {
    if (!opts?.fx) {
      throw new FxError(`inputs are in ${ccy} but no dated FX rate was supplied — conversion must be dated and sourced, never assumed`);
    }
    if (opts.fx.from_ccy !== ccy || opts.fx.to_ccy !== "USD" || !(opts.fx.rate > 0)) {
      throw new FxError(`supplied FX rate ${opts.fx.from_ccy}→${opts.fx.to_ccy} does not cover ${ccy}→USD`);
    }
  }
  const canalized = applyCanalTariffs(resolveLegs(st));
  const warRisked = applyWarRisk(canalized.input, opts?.insurance);
  const resolved = { input: warRisked.input, packages: canalized.packages, war_risk: warRisked.war_risk };
  const m = modes(resolved.input);
  const fullSpeed = {
    balKn: resolved.input.m.balKnF,
    balFo: resolved.input.m.balFoF,
    ladKn: resolved.input.m.ladKnF,
    ladFo: resolved.input.m.ladFoF,
  };
  const runF = runMode(resolved.input, fullSpeed);
  const best = m[m.best];
  if (ccy !== "USD" && opts?.fx) {
    const r = opts.fx.rate;
    fxBlock = {
      currency: ccy,
      usd: {
        tce: best.tce * r,
        result: best.result * r,
        voyage: best.voyage * r,
        gross: best.gross * r,
        all_in_per_mt: best.allIn * r,
      },
      rate: opts.fx,
    };
  }
  const sweepResult = sweep(resolved.input);
  return {
    engine_version: ENGINE_VERSION,
    graph_version: resolved.input.route.graph_version,
    input: resolved.input,
    canal_packages: resolved.packages.length ? resolved.packages : undefined,
    war_risk: resolved.war_risk,
    fx: fxBlock,
    modes: m,
    intake: intake(resolved.input),
    sweep: sweepResult,
    cii: ciiScore(resolved.input, runF),
    sensitivity: sensitivityGrid(resolved.input),
    cash: cash(resolved.input, runF, m.F),
  };
}
