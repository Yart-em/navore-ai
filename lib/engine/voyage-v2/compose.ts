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

export function estimate(st: EstimateInput) {
  const resolved = applyCanalTariffs(resolveLegs(st));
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
    modes: m,
    intake: intake(resolved.input),
    sweep: sweep(resolved.input),
    sensitivity: sensitivityGrid(resolved.input),
    cash: cash(resolved.input, runF, m.F),
  };
}
