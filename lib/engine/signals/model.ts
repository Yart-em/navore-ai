/**
 * Market signals engine v0 (SOW F7): hierarchical partial pooling + impact
 * decomposition. Pure statistics — no LLM, no clock.
 *
 * The two honesty rules are structural, not bolted on:
 *   1. PARTIAL POOLING. A cell with little history is shrunk toward its basin
 *      instead of being trusted with a full estimate; below the basin floor
 *      there is no estimate at all.
 *   2. MIN-EVIDENCE. Below the fitted-n threshold the engine outputs
 *      qualitative direction only — it never fabricates a Δ$/mt.
 */

// ---------------------------------------------------------------------------
// Hierarchical rate model: cell estimates shrunk toward basin priors
// ---------------------------------------------------------------------------

export interface RateObservation {
  cell_id: string;
  basin_id: string;
  /** Fixture rate, $/mt. */
  rate: number;
  /** ISO date — the fit weights by recency from this (X4.1). */
  at: string;
  weight?: number;
}

/**
 * X4.1: time-weighted pooling — weight = exp(−ln2 · age / τ), the same
 * half-life semantics the SQL decayed_score uses, with τ per cell from
 * effective_half_life_hours (war-risk events shrink τ — fresh data dominates
 * exactly when the market is moving). The audited defect this kills:
 * "a 90-day-old fixture weighs the same as yesterday's".
 * Pure, exported — the eval harness scores THIS, never a copy.
 */
export function timeDecayWeight(at: string, now: Date, halfLifeHours: number): number {
  const ageH = (now.getTime() - Date.parse(at)) / 3_600_000;
  if (!Number.isFinite(ageH) || ageH < 0) return 1; // future-dated or unparsable: full weight, never negative
  if (!(halfLifeHours > 0)) return 1;
  return Math.exp(-Math.LN2 * (ageH / halfLifeHours));
}

export interface PoolParams {
  /** Pooling strength: pseudo-observations lent to the basin prior. */
  k: number;
  /** Minimum n before an estimate may be quoted at all (per level). */
  minN: number;
}

export const DEFAULT_POOL: PoolParams = { k: 8, minN: 5 };

export type EstimateBasis = "cell" | "basin" | "none";

export interface PooledEstimate {
  cell_id: string;
  basin_id: string;
  level: number | null;
  sigma: number | null;
  n_cell: number;
  n_basin: number;
  basis: EstimateBasis;
  /** The sentence the UI must be able to show verbatim. */
  note: string;
}

interface Moment {
  n: number;
  mean: number;
  m2: number;
}

function moments(obs: RateObservation[]): Moment {
  let n = 0;
  let mean = 0;
  let m2 = 0;
  for (const o of obs) {
    const w = o.weight ?? 1;
    if (w <= 0) continue;
    const dw = w;
    const delta = o.rate - mean;
    n += dw;
    mean += (delta * dw) / n;
    m2 += delta * (o.rate - mean) * dw;
  }
  return { n, mean, m2 };
}

/**
 * Partial pooling: level = (n_c·mean_c + k·mean_basin) / (n_c + k).
 * A data-rich cell stands on its own; a thin cell is pulled toward the basin
 * by exactly the strength of its thinness; an empty cell inherits the basin
 * and says so. A cell with NO observations of its own can still inherit its
 * basin when the caller names it (`basinOf`) — the alternative was pricing
 * never-seen cells at the floor forever.
 */
export function partialPool(
  cellId: string,
  observations: RateObservation[],
  params: PoolParams = DEFAULT_POOL,
  opts?: { basinOf?: (cellId: string) => string | null },
): PooledEstimate {
  const cellObs = observations.filter((o) => o.cell_id === cellId);
  const basinId = cellObs[0]?.basin_id ?? opts?.basinOf?.(cellId) ?? "";
  const basinObs = basinId ? observations.filter((o) => o.basin_id === basinId) : [];
  const c = moments(cellObs);
  const b = moments(basinObs);

  if (c.n >= params.minN) {
    const level = (c.n * c.mean + params.k * b.mean) / (c.n + params.k);
    const sigma = c.n > 1 ? Math.sqrt(c.m2 / (c.n - 1)) : 0;
    return {
      cell_id: cellId, basin_id: basinId, level, sigma,
      n_cell: c.n, n_basin: b.n, basis: "cell",
      // weighted-n may be fractional and may be quote-heavy — say what n IS,
      // never "fixtures" when the weight is indications (bug-bounty MEDIUM)
      note: `cell-level model, n=${Math.round(c.n * 10) / 10} weighted observations (pooled with basin prior, k=${params.k})`,
    };
  }
  if (b.n >= params.minN) {
    const sigma = b.n > 1 ? Math.sqrt(b.m2 / (b.n - 1)) : 0;
    return {
      cell_id: cellId, basin_id: basinId, level: b.mean, sigma,
      n_cell: c.n, n_basin: b.n, basis: "basin",
      note: `basin-level model, limited cell history (n=${Math.round(c.n * 10) / 10} in cell, ${Math.round(b.n * 10) / 10} in basin, weighted)`,
    };
  }
  return {
    cell_id: cellId, basin_id: basinId, level: null, sigma: null,
    n_cell: c.n, n_basin: b.n, basis: "none",
    note: `insufficient history (n=${c.n} in cell, ${b.n} in basin) — direction only, no fabricated Δ$/mt`,
  };
}

// ---------------------------------------------------------------------------
// Impact decomposition: each signal → Δ$/mt on THIS voyage
// ---------------------------------------------------------------------------

export interface VoyageProfile {
  cargo_qty_mt: number;
  fuel_mt: number;
  days: number;
  cell_id: string;
}

export type SignalUnit =
  | "usd_per_mt_fuel"  // bunker price move, $/mt of fuel
  | "pct_cell_rate"    // market-cell rate move, %
  | "usd_per_day"      // TCE/time-value move, $/day
  | "usd_flat"         // DA / port cost move, $ flat on the voyage
  | "usd_per_mt_cargo"; // already in $/mt of cargo

export interface SignalDelta {
  id: string;
  label: string;
  delta: number;
  unit: SignalUnit;
  /** Where the number came from (feed, broker quote, JWC…). */
  source: string;
  /** 1σ of the delta itself; defaults to 30% of |delta| when not given. */
  sigma?: number;
}

export type Seat = "charterer" | "owner";

export interface ImpactLine {
  id: string;
  label: string;
  delta_usd_mt: number | null; // null = qualitative only
  qualitative: "raises cost" | "lowers cost" | "neutral" | null;
  favors: Seat | null;
  sigma_usd_mt: number | null;
  source: string;
  basis: EstimateBasis;
}

export interface ImpactDecomposition {
  lines: ImpactLine[];
  net_usd_mt: number | null;
  net_sigma_usd_mt: number | null;
  basis_note: string;
}

function toUsdMt(d: SignalDelta, v: VoyageProfile, cellLevel: number | null): number {
  switch (d.unit) {
    case "usd_per_mt_fuel":
      return (d.delta * v.fuel_mt) / v.cargo_qty_mt;
    case "pct_cell_rate":
      return cellLevel != null ? (d.delta / 100) * cellLevel : NaN;
    case "usd_per_day":
      return (d.delta * v.days) / v.cargo_qty_mt;
    case "usd_flat":
      return d.delta / v.cargo_qty_mt;
    case "usd_per_mt_cargo":
      return d.delta;
  }
}

/**
 * Decompose signal deltas into Δ$/mt on the given voyage, basis-checked
 * against the pooled estimate. Below the evidence floor the lines carry
 * direction only — precision is earned and displayed, never assumed.
 */
export function decomposeImpact(
  voyage: VoyageProfile,
  estimate: PooledEstimate,
  deltas: SignalDelta[],
  seat: Seat = "charterer",
): ImpactDecomposition {
  const quantitative = estimate.basis !== "none";
  const lines: ImpactLine[] = deltas.map((d) => {
    const dir: ImpactLine["qualitative"] = d.delta > 0 ? "raises cost" : d.delta < 0 ? "lowers cost" : "neutral";
    // favors is OBJECTIVE, seat-independent: a market/cost rise tightens the
    // market and favors owners; a decline favors charterers. Computing it as
    // "the opposite side from the viewer" told every owner that a rate rise
    // favors the charterer (bug-bounty MEDIUM).
    const favors: ImpactLine["favors"] = d.delta === 0 ? null : d.delta > 0 ? "owner" : "charterer";
    if (!quantitative) {
      return { id: d.id, label: d.label, delta_usd_mt: null, qualitative: dir, favors, sigma_usd_mt: null, source: d.source, basis: estimate.basis };
    }
    const dm = toUsdMt(d, voyage, estimate.level);
    if (!isFinite(dm)) {
      return { id: d.id, label: d.label, delta_usd_mt: null, qualitative: dir, favors, sigma_usd_mt: null, source: d.source, basis: estimate.basis };
    }
    const sD = d.sigma ?? Math.abs(d.delta) * 0.3;
    const sM = Math.abs(toUsdMt({ ...d, delta: sD }, voyage, estimate.level));
    return { id: d.id, label: d.label, delta_usd_mt: dm, qualitative: dir, favors, sigma_usd_mt: sM, source: d.source, basis: estimate.basis };
  });

  const priced = lines.filter((l): l is ImpactLine & { delta_usd_mt: number } => l.delta_usd_mt != null);
  const net = quantitative && priced.length ? priced.reduce((a, l) => a + l.delta_usd_mt, 0) : null;
  const netSigma =
    quantitative && priced.length
      ? Math.sqrt(priced.reduce((a, l) => a + (l.sigma_usd_mt ?? 0) ** 2, 0))
      : null;
  return { lines, net_usd_mt: net, net_sigma_usd_mt: netSigma, basis_note: estimate.note };
}
