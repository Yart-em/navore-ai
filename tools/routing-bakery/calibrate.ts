/**
 * B5 — calibration. Fits multiplicative corrections against the golden set and
 * writes them into the artifact, versioned with it (spec §3 B5).
 *
 * The correction model, applied to the RAW grid distance:
 *
 *   distance = global · (coastal · coastalNm + open_ocean · openNm) + gateNm
 *
 * Canal and river gate legs are never scaled: those are surveyed transit
 * distances, not grid approximations, and stretching them would be inventing
 * error where none exists.
 *
 * THE GUARD THAT MATTERS: a fit is only performed when enough pairs carry an
 * *auditable* reference. Fitting a global scale factor against model-estimated
 * reference distances would be circular — it would tune the engine to reproduce
 * guesses and then report a flattering residual. With too few verified pairs the
 * calibration stays at identity and says so, which leaves distance_nm equal to
 * distance_nm_raw and keeps the engine's error visible instead of absorbed.
 */

import type { Calibration } from "@/lib/engine/routing/types";
import type { Router } from "@/lib/engine/routing/router";

export interface CalibrationInput {
  from: string;
  to: string;
  ref_nm: number;
  ref_source: string;
  gate_distance?: boolean;
}

export interface CalibrationOutcome {
  calibration: Calibration;
  log: string[];
}

/** Minimum verified pairs before a global factor is fitted at all. */
const MIN_PAIRS_FOR_GLOBAL_FIT = 8;
/** A fitted factor outside this range means the geometry is wrong, not miscalibrated. */
const CLAMP = { lo: 0.9, hi: 1.15 };

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function fitCalibration(
  router: Router,
  pairs: CalibrationInput[],
  minPairsForLegClassFit: number,
): CalibrationOutcome {
  const log: string[] = [];
  const identity: Calibration = {
    global: 1,
    coastal: 1,
    open_ocean: 1,
    fitted_on: "",
    residual_median_pct: null,
    residual_max_pct: null,
  };

  const verified = pairs.filter((p) => p.gate_distance === true);
  const samples: { pair: CalibrationInput; scalable: number; gateNm: number; got: number }[] = [];

  for (const p of verified) {
    try {
      const ex = router.explain(p.from, p.to);
      samples.push({
        pair: p,
        scalable: ex.legs.coastalNm + ex.legs.openNm,
        gateNm: ex.legs.gateNm,
        got: ex.result.distance_nm,
      });
    } catch (err) {
      log.push(`B5 skip ${p.from}→${p.to}: ${(err as Error).message}`);
    }
  }

  const residualsAt = (cal: Calibration): number[] =>
    samples.map((s) => {
      const d = cal.global * cal.coastal * s.scalable + s.gateNm; // coastal==open at identity
      return ((d - s.pair.ref_nm) / s.pair.ref_nm) * 100;
    });

  if (samples.length < MIN_PAIRS_FOR_GLOBAL_FIT) {
    const res = residualsAt(identity).map(Math.abs);
    identity.fitted_on =
      `identity — only ${samples.length} of ${pairs.length} golden pairs carry an auditable reference ` +
      `(need ${MIN_PAIRS_FOR_GLOBAL_FIT}). Fitting against model-estimated references would be circular, ` +
      `so no correction is applied and distance_nm === distance_nm_raw.`;
    identity.residual_median_pct = res.length ? round2(median(res)) : null;
    identity.residual_max_pct = res.length ? round2(Math.max(...res)) : null;
    log.push(
      `B5 calibration: NOT fitted — ${samples.length}/${MIN_PAIRS_FOR_GLOBAL_FIT} auditable references. ` +
        `Identity retained; residual on verified pairs: ${res.map((r) => r.toFixed(2) + "%").join(", ") || "n/a"}`,
    );
    return { calibration: identity, log };
  }

  // Per-pair factor that would make this pair exact, then take the median so one
  // bad reference cannot drag the whole fit.
  const factors = samples
    .filter((s) => s.scalable > 1)
    .map((s) => (s.pair.ref_nm - s.gateNm) / s.scalable);
  let global = median(factors);
  let clamped = false;
  if (global < CLAMP.lo || global > CLAMP.hi) {
    clamped = true;
    global = Math.min(CLAMP.hi, Math.max(CLAMP.lo, global));
  }

  const fitted: Calibration = { ...identity, global };
  const res = residualsAt(fitted).map(Math.abs);
  fitted.residual_median_pct = round2(median(res));
  fitted.residual_max_pct = round2(Math.max(...res));
  fitted.fitted_on =
    `global scale fitted on ${samples.length} auditable golden pairs ` +
    `(sources: ${[...new Set(samples.map((s) => s.pair.ref_source))].join(", ")})` +
    (clamped ? ` — CLAMPED to [${CLAMP.lo}, ${CLAMP.hi}]; an unclamped fit outside that band indicates a geometry defect, not miscalibration` : "");

  log.push(
    `B5 calibration: global ${global.toFixed(4)}${clamped ? " (CLAMPED)" : ""} from ${samples.length} pairs; ` +
      `residual median ${fitted.residual_median_pct}%, max ${fitted.residual_max_pct}%`,
  );
  if (samples.length < minPairsForLegClassFit) {
    log.push(
      `B5 per-leg-class factors left at 1.0 — ${samples.length}/${minPairsForLegClassFit} pairs. ` +
        `Splitting coastal vs open-ocean on this few references would overfit.`,
    );
  }
  return { calibration: fitted, log };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
