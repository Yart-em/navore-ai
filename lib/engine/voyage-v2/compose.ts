/**
 * The full deterministic estimate: S1 route resolution → S2–S13.
 * Pure: same input ⇒ byte-identical output, version-stamped (spec §4, §7).
 */

import { ENGINE_VERSION } from "./types";
import type { EstimateInput } from "./types";
import { cash, intake, modes, runMode, sweep } from "./engine";
import { resolveLegs } from "./route";
import type { ResolvedInput } from "./route";

export function estimate(st: EstimateInput) {
  const resolved: ResolvedInput = resolveLegs(st);
  const m = modes(resolved);
  const fullSpeed = {
    balKn: resolved.m.balKnF,
    balFo: resolved.m.balFoF,
    ladKn: resolved.m.ladKnF,
    ladFo: resolved.m.ladFoF,
  };
  const runF = runMode(resolved, fullSpeed);
  return {
    engine_version: ENGINE_VERSION,
    graph_version: resolved.route.graph_version,
    input: resolved,
    modes: m,
    intake: intake(resolved),
    sweep: sweep(resolved),
    cash: cash(resolved, runF, m.F),
  };
}
