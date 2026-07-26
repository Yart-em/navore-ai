/**
 * The timing verdict grammar (Market-Execution-SOW X4.4): deterministic
 * assembly of the five slots — level, momentum, nego_lead, pressure,
 * event_risk — into a direction and a per-seat stance, with a registered
 * flip condition. The LLM may narrate this object; it never computes it
 * (deterministic money math, X0).
 *
 * Everything here is pure and exported. Below the evidence floor the slots
 * degrade to direction-only honesty — the same rule the whole stack lives by.
 */

import type { NegoLead } from "@/lib/signals/nego-lead";

/* ─────────────── momentum: the 7d time-weighted slope ± band ─────────────── */

export interface LevelPoint {
  at: string;
  level: number;
}

/**
 * Weighted least squares of level on time (days), weights = the same
 * exp(−ln2·age/τ) half-life as the pooling (X4.1). Slope is normalized to
 * %/week; the band is the weighted residual sd, also %. Fewer than 3 points →
 * nulls, never a fabricated trend.
 */
export function weightedMomentum(
  points: readonly LevelPoint[],
  now: Date,
  halfLifeHours: number,
): { slope_pct_week: number | null; band_pct: number | null; n: number } {
  if (!(halfLifeHours > 0)) return { slope_pct_week: null, band_pct: null, n: 0 }; // garbage τ is not a trend (bug-bounty)
  const pts = points
    .filter((p) => Number.isFinite(p.level) && Number.isFinite(Date.parse(p.at)))
    .map((p) => ({
      t: (Date.parse(p.at) - now.getTime()) / 86_400_000, // days, ≤ 0
      y: p.level,
      w: Math.exp(-Math.LN2 * (((now.getTime() - Date.parse(p.at)) / 3_600_000) / halfLifeHours)),
    }))
    .filter((p) => p.w > 1e-6);
  if (pts.length < 3) return { slope_pct_week: null, band_pct: null, n: pts.length };

  const wSum = pts.reduce((a, p) => a + p.w, 0);
  const tBar = pts.reduce((a, p) => a + p.w * p.t, 0) / wSum;
  const yBar = pts.reduce((a, p) => a + p.w * p.y, 0) / wSum;
  let sTT = 0, sTY = 0;
  for (const p of pts) {
    sTT += p.w * (p.t - tBar) ** 2;
    sTY += p.w * (p.t - tBar) * (p.y - yBar);
  }
  /*
   * The denominator guard, RELATIVE to the data rather than absolute.
   *
   * This was `yBar === 0` — an exact-equality test on a floating-point weighted
   * mean, which is a different question from "is the mean too small to divide
   * by". A series of −10 / 0 / +10 leaves yBar at about 1.1e−6 rather than at
   * zero, sails through, and reports a slope of 6,311,790,803 %/week. An
   * absolute epsilon does not fix it either: 1.1e−6 is large next to 1e−9 and
   * negligible next to levels of ±10. What matters is the ratio.
   *
   * A series straddling zero has no meaningful percentage change anyway, so
   * nulls are the honest answer, not a rescaled number.
   *
   * Found by the signals_weighting golden set (sw-adv-09) on its first run.
   */
  const scale = pts.reduce((a, p) => a + p.w * Math.abs(p.y), 0) / wSum;
  if (sTT < 1e-9 || !(Math.abs(yBar) > 1e-6 * scale)) {
    return { slope_pct_week: null, band_pct: null, n: pts.length };
  }
  const slopePerDay = sTY / sTT;
  const slopePctWeek = (slopePerDay * 7) / yBar * 100;

  let rss = 0;
  for (const p of pts) rss += p.w * (p.y - (yBar + slopePerDay * (p.t - tBar))) ** 2;
  const bandPct = Math.sqrt(rss / wSum) / yBar * 100;

  return {
    slope_pct_week: Math.round(slopePctWeek * 100) / 100,
    band_pct: Math.round(bandPct * 100) / 100,
    n: pts.length,
  };
}

/* ─────────────────────────── the verdict itself ─────────────────────────── */

export interface VerdictInput {
  cell_id: string;
  level: { value: number | null; sigma: number | null; basis: "cell" | "basin" | "none"; note: string };
  momentum: { slope_pct_week: number | null; band_pct: number | null } | null;
  nego_lead: NegoLead | null;
  pressure: { ratio: number | null; cargoes: number; tonnage: number; note: string } | null;
  event_risk: { severity_sum: number; topics: string[] } | null;
  hit_rate: { hits: number; n: number } | null;
  now: Date;
}

export interface TimingVerdict {
  cell_id: string;
  as_of: string;
  level: VerdictInput["level"];
  momentum: VerdictInput["momentum"];
  nego_lead: NegoLead | null;
  pressure: VerdictInput["pressure"];
  event_risk: { severity_sum: number; note: string };
  /** X4.5: the forward curve is a PROCUREMENT item. This stays null until the
   *  feed is bought — no synthetic forward is ever fabricated from spot history. */
  forward: null;
  forward_note: string;
  hit_rate: { hits: number; n: number; note: string } | null;
  direction: "rising" | "falling" | "flat";
  stance: string;
  flip_condition: { kind: "threshold_cross"; metric: "cell_level_pct"; threshold_pct: number; reference_level: number; note: string } | null;
}

/** The direction score must exceed this to leave "flat". */
export const DIRECTION_THRESHOLD_PCT = 1.5;
/** The flip trip wire never sits tighter than this, however calm the cell. */
export const FLIP_MIN_THRESHOLD_PCT = 3;

export function assembleVerdict(input: VerdictInput, seat: "charterer" | "owner" = "charterer"): TimingVerdict {
  const momentumPct = input.momentum?.slope_pct_week ?? null;
  const spreadPct = input.nego_lead?.spread_pct ?? null;
  const ratio = input.pressure?.ratio ?? null;

  // Deterministic direction: momentum + counter spread + log pressure.
  // Missing inputs contribute nothing (never zero-filled into a fake signal).
  let score = 0;
  let terms = 0;
  if (momentumPct != null) { score += momentumPct; terms++; }
  if (spreadPct != null) { score += spreadPct; terms++; }
  if (ratio != null) { score += 2 * Math.log(Math.max(ratio, 0.25)); terms++; } // zero cargoes IS evidence — clamp, never drop (bug-bounty)
  const direction: TimingVerdict["direction"] =
    terms === 0 ? "flat" : score > DIRECTION_THRESHOLD_PCT ? "rising" : score < -DIRECTION_THRESHOLD_PCT ? "falling" : "flat";

  const evSum = input.event_risk?.severity_sum ?? 0;
  const evNote = evSum > 0
    ? `${input.event_risk!.topics.length} active risk topic(s) on the route (severity ${evSum}) — τ is shrunk, fresh data dominates`
    : "no active risk topics on the route";

  let stance: string;
  if (terms === 0) {
    stance = "no timing edge — below the evidence floor, direction only";
  } else if (seat === "charterer") {
    stance = direction === "rising" ? "fix sooner — level momentum, counters and/or pressure point up"
      : direction === "falling" ? "patient — the board is softening"
      : "no timing edge — the signals disagree or are flat";
  } else {
    stance = direction === "rising" ? "hold — the board is firming"
      : direction === "falling" ? "fix sooner — levels are slipping"
      : "no timing edge — the signals disagree or are flat";
  }

  const hit = input.hit_rate;
  const hitLine = hit && hit.n >= 3
    ? { hits: hit.hits, n: hit.n, note: `this cell's calls: ${hit.hits}/${hit.n} inside band — quote it or don't make the claim` }
    : null;

  const ref = input.level.value;
  const bandPct = input.momentum?.band_pct ?? null;
  const flipThreshold = Math.max(FLIP_MIN_THRESHOLD_PCT, 2 * (bandPct ?? 0));
  const flip = ref != null
    ? {
        kind: "threshold_cross" as const,
        metric: "cell_level_pct" as const,
        threshold_pct: Math.round(flipThreshold * 100) / 100,
        reference_level: ref,
        note: `cell level moves > ${Math.round(flipThreshold * 100) / 100}% from ${ref} — this stance is stale`,
      }
    : null;

  return {
    cell_id: input.cell_id,
    as_of: input.now.toISOString().slice(0, 10),
    level: input.level,
    momentum: input.momentum ?? null,
    nego_lead: input.nego_lead ?? null,
    pressure: input.pressure ?? null,
    event_risk: { severity_sum: evSum, note: evNote },
    forward: null,
    forward_note: "forward curve is a procurement item (Baltic/FFA) — null until procured; no synthetic forward is ever fabricated from spot history (X4.5)",
    hit_rate: hitLine,
    direction,
    stance,
    flip_condition: flip,
  };
}
