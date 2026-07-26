import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { resolveRegion, dwtToClass } from "@/lib/market-cells";
import { partialPool, DEFAULT_POOL, timeDecayWeight, type RateObservation, type PooledEstimate } from "@/lib/engine/signals/model";

/**
 * Sensitivity fit worker (SOW F7, Market-Execution X4.1): the partial-pool
 * fit per market cell, from the firm's own ledger. Fixtures are ground truth
 * (concluded deals); quotes are evidence (weight 0.5). A cell below the
 * fitted-n floor inherits the basin and says so — no fabricated levels.
 *
 * v0.2: TIME-WEIGHTED pooling. Each observation's weight is multiplied by
 * exp(−ln2·age/τ) with τ per cell from effective_half_life_hours — the SQL
 * function is THE definition (war-risk events shrink τ), read via rpc, never
 * re-implemented here. A 90-day-old fixture no longer weighs the same as
 * yesterday's. Runs weekly (was monthly) plus event-triggered (≥3 released
 * fixtures in a lane — the release worker calls in directly).
 *
 * Pure in spirit: observation-building is exported and unit-tested without
 * the DB; the worker only gathers and persists.
 */

export const SIGNALS_FIT_VERSION = "signals-fit-v0.2";
const QUOTE_WEIGHT = 0.5;
/** Matches the coalesce(...,96) default the views use when a cell has no row. */
const DEFAULT_TAU_HOURS = 96;

export interface FixtureRow {
  rate: { value?: number | null; unit?: string | null; currency?: string | null } | null;
  terms: { load_port?: string | null; disch_port?: string | null } | null;
  fixed_on: string | null;
  imo?: number | null;
}

export interface QuoteRow {
  payload: { value?: number | null; unit?: string | null; currency?: string | null; dwt?: number | null; load_port?: string | null; disch_port?: string | null } | null;
  observed_at: string;
}

/** A fixture row → observation, or null (lumpsum/day rates don't fit a $/mt pool). */
export function fixtureToObservation(
  f: FixtureRow,
  laneToCell: (vesselClass: string, loadRegion: string, dischRegion: string) => { cellId: string; basinId: string } | null,
  vesselClassOf: (f: FixtureRow) => string | null,
): RateObservation | null {
  if (f.rate?.unit !== "usd_per_mt" || typeof f.rate.value !== "number" || !f.fixed_on) return null;
  const load = resolveRegion(f.terms?.load_port);
  const disch = resolveRegion(f.terms?.disch_port);
  const cls = vesselClassOf(f);
  if (!load || !disch || !cls) return null;
  const cell = laneToCell(cls, load, disch);
  if (!cell) return null;
  return { cell_id: cell.cellId, basin_id: cell.basinId, rate: f.rate.value, at: f.fixed_on, weight: 1 };
}

/** A quote evidence row → observation (weight 0.5 — indications, not deals). */
export function quoteToObservation(
  q: QuoteRow,
  laneToCell: (vesselClass: string, loadRegion: string, dischRegion: string) => { cellId: string; basinId: string } | null,
  vesselClassOf: (q: QuoteRow) => string | null,
): RateObservation | null {
  if (q.payload?.unit !== "usd_per_mt" || typeof q.payload.value !== "number") return null;
  const load = resolveRegion(q.payload.load_port);
  const disch = resolveRegion(q.payload.disch_port);
  const cls = vesselClassOf(q);
  if (!load || !disch || !cls) return null;
  const cell = laneToCell(cls, load, disch);
  if (!cell) return null;
  return { cell_id: cell.cellId, basin_id: cell.basinId, rate: q.payload.value, at: q.observed_at, weight: QUOTE_WEIGHT };
}

export interface FitStats {
  fixtures_seen: number;
  quotes_seen: number;
  observations: number;
  cells_fitted: number;
  cells_basin_basis: number;
  cells_below_floor: number;
  trigger: string;
  errors: string[];
}

export async function runSignalsFit(trigger: "scheduled" | "event" = "scheduled", triggerLanes: string[] = []): Promise<FitStats> {
  const db = supabaseAdmin();
  const stats: FitStats = { fixtures_seen: 0, quotes_seen: 0, observations: 0, cells_fitted: 0, cells_basin_basis: 0, cells_below_floor: 0, trigger: trigger === "event" ? `event (${triggerLanes.length} lanes hot)` : "scheduled", errors: [] };

  // lane → market cell map (from the 0009 view)
  const { data: lanes, error: laneErr } = await db.from("market_cell_lanes").select("market_cell_id, vessel_class, load_region, disch_region");
  if (laneErr) throw new Error(`lane fetch: ${laneErr.message}`);
  const laneMap = new Map<string, { cellId: string; basinId: string }>();
  const cellBasin = new Map<string, string>();
  for (const l of lanes ?? []) {
    laneMap.set(`${l.vessel_class}|${l.load_region}|${l.disch_region}`, {
      cellId: String(l.market_cell_id),
      basinId: `${l.load_region}|${l.disch_region}`,
    });
    cellBasin.set(String(l.market_cell_id), `${l.load_region}|${l.disch_region}`);
  }
  const laneToCell = (cls: string, load: string, disch: string) => laneMap.get(`${cls}|${load}|${disch}`) ?? null;

  // fixtures: usd_per_mt concluded deals with both ports resolvable.
  // The P&C hatch binds the fit too (X8.2): a private fixture never moves a
  // level the whole firm reads. Failed subs and disputed detections are not
  // market evidence either — a collapsed deal's rate is a ghost print.
  const { data: fixtures, error: fxErr } = await db
    .from("fixtures")
    .select("rate, terms, fixed_on, imo")
    .not("rate", "is", null)
    .not("fixed_on", "is", null)
    .eq("private", false)
    .eq("disputed", false)
    .or("subs_status.is.null,subs_status.neq.failed")
    .order("fixed_on", { ascending: false })
    .limit(5000);
  if (fxErr) throw new Error(`fixtures fetch: ${fxErr.message}`);
  stats.fixtures_seen = fixtures?.length ?? 0;

  const imos = [...new Set((fixtures ?? []).map((f) => f.imo).filter((x): x is number => x != null))];
  const classByImo = new Map<number, string>();
  if (imos.length) {
    const { data: vs } = await db.from("vessels").select("imo, vessel_class").in("imo", imos);
    for (const v of vs ?? []) if (v.vessel_class) classByImo.set(v.imo as number, v.vessel_class as string);
  }

  // quote evidence with a lane (private-flagged excluded — same X8.2 contract)
  const { data: quotes, error: qErr } = await db
    .from("evidence")
    .select("payload, observed_at")
    .eq("fact_type", "quote")
    .eq("quarantined", false)
    .eq("private", false)
    .order("observed_at", { ascending: false })
    .limit(5000);
  if (qErr) throw new Error(`quotes fetch: ${qErr.message}`);
  stats.quotes_seen = quotes?.length ?? 0;

  const observations: RateObservation[] = [];
  const nFixturesPerCell = new Map<string, number>();
  for (const f of fixtures ?? []) {
    const o = fixtureToObservation(f as FixtureRow, laneToCell, (fx) => classByImo.get(fx.imo as number) ?? null);
    if (o) {
      observations.push(o);
      nFixturesPerCell.set(o.cell_id, (nFixturesPerCell.get(o.cell_id) ?? 0) + 1);
    }
  }
  const nQuotesPerCell = new Map<string, number>();
  for (const q of quotes ?? []) {
    const p = (q as QuoteRow).payload ?? {};
    const cls = typeof p.dwt === "number" ? dwtToClass(p.dwt) : null;
    const o = quoteToObservation(q as QuoteRow, laneToCell, () => cls);
    if (o) {
      observations.push(o);
      nQuotesPerCell.set(o.cell_id, (nQuotesPerCell.get(o.cell_id) ?? 0) + 1);
    }
  }
  stats.observations = observations.length;

  // X4.1: τ per cell from effective_half_life_hours — THE definition lives in
  // SQL (war-risk events shrink τ); read via rpc, never re-implemented. A cell
  // without a row falls back to the same 96h the views coalesce to.
  const now = new Date();
  const tauByCellId = new Map<string, number>();
  const obsCellIds = [...new Set(observations.map((o) => o.cell_id))];
  await Promise.all(
    obsCellIds.map(async (cellId) => {
      const { data, error } = await db.rpc("effective_half_life_hours", { p_market_cell_id: Number(cellId) });
      if (error) {
        stats.errors.push(`tau rpc cell ${cellId}: ${error.message} (fell back to ${DEFAULT_TAU_HOURS}h)`);
        tauByCellId.set(cellId, DEFAULT_TAU_HOURS);
      } else {
        const tau = Number(data);
        tauByCellId.set(cellId, Number.isFinite(tau) && tau > 0 ? tau : DEFAULT_TAU_HOURS);
      }
    }),
  );
  for (const o of observations) {
    o.weight = (o.weight ?? 1) * timeDecayWeight(o.at, now, tauByCellId.get(o.cell_id) ?? DEFAULT_TAU_HOURS);
  }

  // fit each seeded cell (and any cell that gained observations)
  const cellIds = new Set([...laneMap.values().map((m) => m.cellId), ...observations.map((o) => o.cell_id)]);
  const fitted: PooledEstimate[] = [];
  for (const cellId of cellIds) {
    const est = partialPool(cellId, observations, DEFAULT_POOL, {
      basinOf: (id) => cellBasin.get(id) ?? null,
    });
    fitted.push(est);
    if (est.basis === "basin") stats.cells_basin_basis++;
    if (est.basis === "none") stats.cells_below_floor++;
  }

  // persist (upsert per cell — the fit is the current model, history lives in audit)
  for (const est of fitted) {
    const { error } = await db.from("signals_models").upsert({
      market_cell_id: Number(est.cell_id),
      level_usd_mt: est.level,
      sigma: est.sigma,
      n_fixtures: nFixturesPerCell.get(est.cell_id) ?? 0,
      n_quotes: nQuotesPerCell.get(est.cell_id) ?? 0,
      basis: est.basis,
      note: est.note,
      fitted_at: new Date().toISOString(),
      engine_version: SIGNALS_FIT_VERSION,
    });
    if (error) stats.errors.push(`cell ${est.cell_id}: ${error.message}`);
    else stats.cells_fitted++;
  }

  await appendAuditLog(db, "worker:signals-fit", { version: SIGNALS_FIT_VERSION, stats });
  return stats;
}
