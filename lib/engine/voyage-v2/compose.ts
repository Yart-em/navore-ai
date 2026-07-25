/**
 * The full deterministic estimate: S1 route resolution → S2–S13.
 * Pure: same input ⇒ byte-identical output, version-stamped (spec §4, §7).
 */

import { ENGINE_VERSION } from "./types";
import type { EstimateInput } from "./types";
import { cash, intake, modes, runMode, sensitivityGrid, sweep } from "./engine";
import { resolveLegs } from "./route";
import type { ResolvedInput } from "./route";
import { priceCanal, type CanalPackage } from "./canal-tariffs";
import { priceWarRisk, type ApRow, type WarRiskResult } from "./insurance";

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
  opts?: { insurance?: { hull_usd: number; ap_table: ApRow[]; crew_war_per_day?: number } },
) {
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
  return {
    engine_version: ENGINE_VERSION,
    graph_version: resolved.input.route.graph_version,
    input: resolved.input,
    canal_packages: resolved.packages.length ? resolved.packages : undefined,
    war_risk: resolved.war_risk,
    modes: m,
    intake: intake(resolved.input),
    sweep: sweep(resolved.input),
    sensitivity: sensitivityGrid(resolved.input),
    cash: cash(resolved.input, runF, m.F),
  };
}
