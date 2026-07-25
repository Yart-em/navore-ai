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
 *
 * SECOND GUARD: every residual and every fitted factor is computed with the
 * EXACT formula Router.computeRoute applies, over the same per-class leg split
 * (coastal / open-ocean separated, never merged). Fitting on merged legs while
 * the runtime scales the classes separately would make the baked residuals
 * disagree with the served distances the moment either class factor left 1.0.
 * The coastal/open-ocean factors themselves are fitted (alternating-median, a
 * robust two-parameter solve) only when the auditable set reaches
 * min_gated_pairs_for_leg_class_fit; below that they stay 1.0 — splitting two
 * factors onto a handful of references would overfit.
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

interface Sample {
  pair: CalibrationInput;
  coastalNm: number;
  openNm: number;
  gateNm: number;
}

/** The exact formula Router.computeRoute applies — keep the two in lockstep. */
const applyModel = (cal: Calibration, s: Sample): number =>
  cal.global * (cal.coastal * s.coastalNm + cal.open_ocean * s.openNm) + s.gateNm;

const clamp = (n: number): { value: number; clamped: boolean } => ({
  value: Math.min(CLAMP.hi, Math.max(CLAMP.lo, n)),
  clamped: n < CLAMP.lo || n > CLAMP.hi,
});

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
  const samples: Sample[] = [];

  for (const p of verified) {
    try {
      const ex = router.explain(p.from, p.to);
      samples.push({
        pair: p,
        coastalNm: ex.legs.coastalNm,
        openNm: ex.legs.openNm,
        gateNm: ex.legs.gateNm,
      });
    } catch (err) {
      log.push(`B5 skip ${p.from}→${p.to}: ${(err as Error).message}`);
    }
  }

  const residualsAt = (cal: Calibration): number[] =>
    samples.map((s) => ((applyModel(cal, s) - s.pair.ref_nm) / s.pair.ref_nm) * 100);

  const describe = (cal: Calibration): string =>
    `residual median ${cal.residual_median_pct}%, max ${cal.residual_max_pct}%`;

  const finish = (cal: Calibration, fittedOn: string, clampedNote: string): Calibration => {
    const res = residualsAt(cal).map(Math.abs);
    cal.residual_median_pct = res.length ? round2(median(res)) : null;
    cal.residual_max_pct = res.length ? round2(Math.max(...res)) : null;
    cal.fitted_on = fittedOn + clampedNote;
    return cal;
  };

  if (samples.length < MIN_PAIRS_FOR_GLOBAL_FIT) {
    const cal = finish(
      identity,
      `identity — only ${samples.length} of ${pairs.length} golden pairs carry an auditable reference ` +
        `(need ${MIN_PAIRS_FOR_GLOBAL_FIT}). Fitting against model-estimated references would be circular, ` +
        `so no correction is applied and distance_nm === distance_nm_raw.`,
      "",
    );
    log.push(
      `B5 calibration: NOT fitted — ${samples.length}/${MIN_PAIRS_FOR_GLOBAL_FIT} auditable references. ` +
        `Identity retained; residual on verified pairs: ${
          residualsAt(identity).map((r) => r.toFixed(2) + "%").join(", ") || "n/a"
        }`,
    );
    return { calibration: cal, log };
  }

  // Per-pair factor that would make this pair exact, then take the median so one
  // bad reference cannot drag the whole fit.
  const globalFit = (cal: Calibration): { value: number; clamped: boolean } => {
    const factors = samples
      .map((s) => (s.pair.ref_nm - s.gateNm) / (cal.coastal * s.coastalNm + cal.open_ocean * s.openNm))
      .filter((f) => isFinite(f));
    return clamp(median(factors));
  };

  const g0 = globalFit(identity);
  const fitted: Calibration = {
    ...identity,
    global: g0.value,
  };
  const sources = [...new Set(samples.map((s) => s.pair.ref_source))].join(", ");
  const clampNote = g0.clamped
    ? ` — CLAMPED to [${CLAMP.lo}, ${CLAMP.hi}]; an unclamped fit outside that band indicates a geometry defect, not miscalibration`
    : "";

  if (samples.length < minPairsForLegClassFit) {
    log.push(
      `B5 calibration: global ${fitted.global.toFixed(4)}${g0.clamped ? " (CLAMPED)" : ""} from ${samples.length} pairs`,
    );
    log.push(
      `B5 per-leg-class factors left at 1.0 — ${samples.length}/${minPairsForLegClassFit} pairs. ` +
        `Splitting coastal vs open-ocean on this few references would overfit.`,
    );
    finish(fitted, `global scale fitted on ${samples.length} auditable golden pairs (sources: ${sources})`, clampNote);
    log.push(`B5 ${describe(fitted)}`);
    return { calibration: fitted, log };
  }

  // ---- two-class fit (enough auditable pairs) -------------------------------
  // Robust alternating solve: coastal and open_ocean each take the median of the
  // per-pair factors implied by holding the other fixed, iterated to a fixpoint.
  // Median (not least-squares) so one bad reference moves nothing.
  let coastal = 1;
  let open = 1;
  let classClamped = false;
  for (let iter = 0; iter < 6; iter++) {
    const target = samples.map((s) => (s.pair.ref_nm - s.gateNm) / fitted.global);
    const cFactors = samples
      .map((s, i) => (s.coastalNm > 1 ? (target[i] - open * s.openNm) / s.coastalNm : NaN))
      .filter((f) => isFinite(f) && f > 0);
    const oFactors = samples
      .map((s, i) => (s.openNm > 1 ? (target[i] - coastal * s.coastalNm) / s.openNm : NaN))
      .filter((f) => isFinite(f) && f > 0);
    const cNext = cFactors.length >= 4 ? clamp(median(cFactors)) : { value: coastal, clamped: false };
    const oNext = oFactors.length >= 4 ? clamp(median(oFactors)) : { value: open, clamped: false };
    classClamped = classClamped || cNext.clamped || oNext.clamped;
    if (Math.abs(cNext.value - coastal) < 1e-4 && Math.abs(oNext.value - open) < 1e-4) {
      coastal = cNext.value;
      open = oNext.value;
      break;
    }
    coastal = cNext.value;
    open = oNext.value;
  }

  // Re-fit global on top of the class factors, then keep the split only if it
  // actually beats global-only — otherwise it is complexity without evidence.
  const withClasses: Calibration = { ...identity, coastal, open_ocean: open };
  const g1 = globalFit(withClasses);
  withClasses.global = g1.value;

  const globalOnly = finish({ ...fitted }, "", "");
  const split = finish({ ...withClasses }, "", "");
  const better =
    (split.residual_median_pct ?? Infinity) < (globalOnly.residual_median_pct ?? Infinity) &&
    (split.residual_max_pct ?? Infinity) <= (globalOnly.residual_max_pct ?? Infinity);

  if (!better) {
    log.push(
      `B5 leg-class fit (coastal ${coastal.toFixed(4)}, open ${open.toFixed(4)}) did not beat global-only ` +
        `(median ${split.residual_median_pct}% vs ${globalOnly.residual_median_pct}%) — kept global-only.`,
    );
    finish(fitted, `global scale fitted on ${samples.length} auditable golden pairs (sources: ${sources})`, clampNote);
    log.push(`B5 ${describe(fitted)}`);
    return { calibration: fitted, log };
  }

  finish(
    withClasses,
    `global ${withClasses.global.toFixed(4)} with coastal ${coastal.toFixed(4)} / open-ocean ${open.toFixed(4)} ` +
      `fitted on ${samples.length} auditable golden pairs (sources: ${sources})`,
    clampNote + (classClamped ? ` — class factors clamped to [${CLAMP.lo}, ${CLAMP.hi}]` : ""),
  );
  log.push(
    `B5 calibration: global ${withClasses.global.toFixed(4)}, coastal ${coastal.toFixed(4)}, open ${open.toFixed(4)} ` +
      `from ${samples.length} pairs — ${describe(withClasses)} (global-only median was ${globalOnly.residual_median_pct}%)`,
  );
  return { calibration: withClasses, log };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
