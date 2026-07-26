/**
 * Statistics for small golden sets.
 *
 * Eval-Suite-Design.md §1.6 / §5: these sets are small, so aggregates alone
 * lie. Everything here exists to keep the harness honest about that — interval
 * estimates instead of bare proportions, a paired test for model comparison,
 * and a stated detectable effect size next to every gate.
 */

/** Two-sided z for a normal tail. Only the handful we need, exact enough. */
const Z = { "0.90": 1.6449, "0.95": 1.9600, "0.99": 2.5758 } as const;

/**
 * Wilson score interval. Preferred over normal-approximation here because it
 * behaves at the extremes: 20/20 correct returns [0.839, 1] rather than the
 * [1, 1] that Wald would claim.
 */
export function wilson(successes: number, n: number, conf: keyof typeof Z = "0.95") {
  // No data means no interval. Returning [0,0] would assert certainty from
  // nothing, and successes>n would put a negative under the square root.
  if (!Number.isFinite(n) || n <= 0) return { low: NaN, high: NaN, p: NaN };
  if (successes < 0 || successes > n) return { low: NaN, high: NaN, p: NaN };
  const z = Z[conf];
  const p = successes / n;
  const d = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const halfWidth = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return {
    p,
    low: Math.max(0, (centre - halfWidth) / d),
    high: Math.min(1, (centre + halfWidth) / d),
  };
}

/**
 * Minimum detectable effect for a two-proportion comparison at this n
 * (α=0.05, power=0.80). The design doc requires the detectable effect size be
 * stated per task rather than implied — a 20-case canary cannot see 3%.
 *
 * Read it as a CONSERVATIVE BOUND, not a measurement: variance is taken at a
 * reference rate rather than the observed one, and the paired McNemar test used
 * for model-vs-model comparison is strictly more powerful than this unpaired
 * formula. It overstates the drop needed; it never understates it.
 */
export function detectableEffect(n: number, p = 0.9): number {
  if (n <= 0) return 1;
  const zA = Z["0.95"]; // two-sided α
  const zB = 0.8416; // power 0.80
  // Variance is taken at a reference rate, not the observed one: a run that
  // happens to score 100% has zero sample variance and would otherwise claim
  // it can detect any drop at all.
  const ref = Math.min(0.95, Math.max(0.5, p));
  return Math.min(1, (zA + zB) * Math.sqrt((2 * ref * (1 - ref)) / n));
}

/** Exact two-sided binomial tail — used by McNemar on the discordant pairs. */
export function binomialTwoSided(k: number, n: number, p = 0.5): number {
  if (n === 0) return 1;
  // Invalid input must not read as "maximally significant".
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 0 || k > n) return 1;
  if (p <= 0 || p >= 1) return 1;
  const pmf = (i: number) => Math.exp(logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log(1 - p));
  const target = pmf(k) * (1 + 1e-9);
  let sum = 0;
  for (let i = 0; i <= n; i++) {
    const v = pmf(i);
    if (v <= target) sum += v;
  }
  return Math.min(1, sum);
}

function logChoose(n: number, k: number): number {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

/** Lanczos approximation; plenty for the n we deal with. */
function logGamma(x: number): number {
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

export interface McNemarResult {
  /** A right, B wrong */
  b: number;
  /** A wrong, B right */
  c: number;
  n_discordant: number;
  p_value: number;
  /** true when the difference clears α — on these n it usually will not */
  significant: boolean;
  winner: "A" | "B" | "tie";
}

/**
 * McNemar's exact test on paired case outcomes (§3.3). Comparing two models by
 * eyeballing aggregate accuracy is how a 2-case difference gets shipped as an
 * improvement; this only looks at the cases that flipped.
 */
export function mcnemar(
  a: Map<string, boolean>,
  b: Map<string, boolean>,
  alpha = 0.05,
): McNemarResult {
  let bb = 0;
  let cc = 0;
  for (const [id, aPass] of a) {
    if (!b.has(id)) continue; // only cases both runs saw
    const bPass = b.get(id)!;
    if (aPass && !bPass) bb++;
    else if (!aPass && bPass) cc++;
  }
  const nd = bb + cc;
  const p = binomialTwoSided(Math.min(bb, cc), nd);
  return {
    b: bb,
    c: cc,
    n_discordant: nd,
    p_value: p,
    significant: nd > 0 && p < alpha,
    winner: bb === cc ? "tie" : bb > cc ? "A" : "B",
  };
}

/** Multi-label P/R/F1, micro-averaged over labels. */
export function multiLabelF1(
  expected: string[][],
  actual: string[][],
): { precision: number; recall: number; f1: number; tp: number; fp: number; fn: number } {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  // LOW #12: iterate the longer side, or predictions past the expected length
  // are never counted as false positives.
  const rows = Math.max(expected.length, actual.length);
  for (let i = 0; i < rows; i++) {
    const e = new Set(expected[i] ?? []);
    const a = new Set(actual[i] ?? []);
    for (const l of a) (e.has(l) ? tp++ : fp++);
    for (const l of e) if (!a.has(l)) fn++;
  }
  // Nothing scored at all: not perfect, undefined. NaN propagates to the gate,
  // which reads it as a failure rather than a clean sweep.
  if (tp + fp + fn === 0) return { precision: NaN, recall: NaN, f1: NaN, tp, fp, fn };
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { precision, recall, f1, tp, fp, fn };
}

export interface CalibrationInput {
  confidence: number;
  correct: boolean;
}

/**
 * Expected Calibration Error with equal-width bins, plus the reliability curve
 * behind it. §3.1: a miscalibrated extractor corrupts every downstream number
 * while looking fine on accuracy, so this is gated like accuracy.
 */
export interface CalibrationResult {
  ece: number;
  bins: { lo: number; hi: number; n: number; mean_conf: number; accuracy: number }[];
  n: number;
  /** points dropped as non-finite or outside [0,1] — reported, never silent */
  rejected: number;
}
export function calibration(points: CalibrationInput[], nBins = 10): CalibrationResult {
  const bins = Array.from({ length: nBins }, (_, i) => ({
    lo: i / nBins,
    hi: (i + 1) / nBins,
    n: 0,
    sum_conf: 0,
    correct: 0,
  }));
  // A confidence is a probability. NaN/Infinity used to index bins[NaN] and
  // crash; 90 (percent) used to bin into the top decile and report ECE 89.
  // Both are input defects, so they are rejected and counted, not coerced.
  let rejected = 0;
  const usable: CalibrationInput[] = [];
  for (const pt of points) {
    if (!Number.isFinite(pt.confidence) || pt.confidence < 0 || pt.confidence > 1) {
      rejected++;
      continue;
    }
    usable.push(pt);
  }
  for (const pt of usable) {
    const c = Math.min(0.999999, Math.max(0, pt.confidence));
    const idx = Math.min(nBins - 1, Math.floor(c * nBins));
    bins[idx].n++;
    bins[idx].sum_conf += c;
    if (pt.correct) bins[idx].correct++;
  }
  const n = usable.length;
  let ece = 0;
  const out = bins.map((b) => {
    const acc = b.n ? b.correct / b.n : 0;
    const meanConf = b.n ? b.sum_conf / b.n : 0;
    if (b.n) ece += (b.n / n) * Math.abs(acc - meanConf);
    return { lo: b.lo, hi: b.hi, n: b.n, mean_conf: meanConf, accuracy: acc };
  });
  return { ece: n ? ece : NaN, bins: out, n, rejected };
}

/** Numeric compare with tolerance; strings compared case/space-insensitively. */
export function valueEquals(expected: unknown, actual: unknown, tolerance = 0): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined;
  if (typeof expected === "number" && typeof actual === "number") {
    if (!Number.isFinite(expected) || !Number.isFinite(actual)) return expected === actual;
    if (tolerance > 0) {
      const scale = Math.max(Math.abs(expected), 1e-9);
      return Math.abs(expected - actual) / scale <= tolerance;
    }
    return expected === actual;
  }
  if (typeof expected === "string" && typeof actual === "string") {
    return norm(expected) === norm(actual);
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return false;
    return expected.every((e, i) => valueEquals(e, actual[i], tolerance));
  }
  if (typeof expected === "object" && typeof actual === "object" && actual !== null) {
    // Structural key comparison is vacuously true for objects with no own
    // enumerable keys (Date, Set, Map) and conflates [] with {}. Compare the
    // built-in tag first so two different Dates are not "equal".
    const tag = (v: unknown) => Object.prototype.toString.call(v);
    if (tag(expected) !== tag(actual)) return false;
    if (Array.isArray(expected) !== Array.isArray(actual)) return false;
    if (expected instanceof Date || actual instanceof Date) {
      return expected instanceof Date && actual instanceof Date
        ? expected.getTime() === actual.getTime()
        : false;
    }
    const ek = Object.keys(expected as object).sort();
    const ak = Object.keys(actual as object).sort();
    if (ek.length === 0 && ak.length === 0 && tag(expected) !== "[object Object]") {
      // Set/Map and friends carry no own keys; refuse rather than pass blindly.
      return false;
    }
    if (ek.join("|") !== ak.join("|")) return false;
    return ek.every((k) =>
      valueEquals((expected as Record<string, unknown>)[k], (actual as Record<string, unknown>)[k], tolerance),
    );
  }
  return expected === actual;
}

function norm(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}
