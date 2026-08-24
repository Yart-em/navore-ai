import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { resolveRegion } from "@/lib/market-cells";
import { gazetteerCached, loadGazetteer, nameForCode } from "@/lib/engine/matching/gazetteer";

/**
 * Rolling calibration bias (SOW F6): realized voyage results close the loop.
 * bias = median(realized_freight / engine_breakeven − 1) per trade lane over a
 * rolling window. A lane below the n-floor has no bias — and says so, rather
 * than fitting noise. Applied to future estimates AND disclosed.
 */

export const CALIBRATION_VERSION = "calibration-v0.1";
const WINDOW_DAYS = 90;
const MIN_N = 3;

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Port text → basin, accepting BOTH vocabularies the ledger carries: free
 * broker names ("Santos") via market-cells, and UN/LOCODEs ("BRSSZ") via the
 * gazetteer's code→name (X55.10 — warmed by runCalibrationFit; the demoted
 * artifact baseline covers artifact-era codes when cold, never the live
 * routing artifact). Anything else stays null — never a guess.
 */
export function toRegion(portText: string | null | undefined): string | null {
  if (!portText) return null;
  const direct = resolveRegion(portText);
  if (direct) return direct;
  const upper = portText.toUpperCase().trim();
  if (/^[A-Z]{5}$/.test(upper)) {
    const name = nameForCode(gazetteerCached(), upper);
    if (name) return resolveRegion(name);
  }
  return null;
}

export interface EstimateForBias {
  engine_version: string;
  outputs: Record<string, unknown>;
  created_at: string;
}

/** Extract (lane, breakeven_usd_mt) from a logged estimate, v0 or v2 shape. */
export function breakevenOf(e: EstimateForBias): { lane: string; breakeven: number } | null {
  const o = e.outputs as Record<string, unknown>;
  // v2: outputs.modes.F.beFreight + input rows in outputs.input.rows
  const modes = o.modes as { F?: { beFreight?: number } } | undefined;
  if (modes?.F?.beFreight != null && modes.F.beFreight > 0) {
    const input = o.input as { rows?: { unlocode?: string; purpose?: string }[] } | undefined;
    const rows = input?.rows ?? [];
    const load = rows.find((r) => r.purpose === "load")?.unlocode;
    const disch = rows.find((r) => r.purpose === "disch")?.unlocode;
    const lr = load ? toRegion(load) : null;
    const dr = disch ? toRegion(disch) : null;
    if (!lr || !dr) return null;
    return { lane: `${lr}→${dr}`, breakeven: modes.F.beFreight };
  }
  // v0: outputs.result.breakeven_rate_usd_mt_at_target_tce.rate + outputs.route
  const result = o.result as { breakeven_rate_usd_mt_at_target_tce?: { rate?: number } } | undefined;
  const route = o.route as { load?: string; disch?: string } | undefined;
  if (result?.breakeven_rate_usd_mt_at_target_tce?.rate && route?.load && route?.disch) {
    const lr = toRegion(route.load);
    const dr = toRegion(route.disch);
    if (!lr || !dr) return null;
    return { lane: `${lr}→${dr}`, breakeven: result.breakeven_rate_usd_mt_at_target_tce.rate };
  }
  return null;
}

/** Realized fixture → (lane, realized_usd_mt), usd_per_mt only. */
export function realizedOf(f: {
  rate: { value?: number | null; unit?: string | null } | null;
  terms: { load_port?: string | null; disch_port?: string | null } | null;
}): { lane: string; realized: number } | null {
  if (f.rate?.unit !== "usd_per_mt" || typeof f.rate.value !== "number") return null;
  const lr = toRegion(f.terms?.load_port);
  const dr = toRegion(f.terms?.disch_port);
  if (!lr || !dr) return null;
  return { lane: `${lr}→${dr}`, realized: f.rate.value };
}

export interface CalibrationStats {
  estimates_seen: number;
  fixtures_seen: number;
  pairs: number;
  lanes_fitted: number;
  lanes_below_floor: number;
  errors: string[];
}

export async function runCalibrationFit(): Promise<CalibrationStats> {
  const db = supabaseAdmin();
  const stats: CalibrationStats = { estimates_seen: 0, fixtures_seen: 0, pairs: 0, lanes_fitted: 0, lanes_below_floor: 0, errors: [] };
  // X55.10: the code→name rung of toRegion is the gazetteer's — warm it for
  // the run; a failed read degrades to the frozen alias baseline, named
  try {
    await loadGazetteer(db);
  } catch (e) {
    stats.errors.push(`gazetteer warm failed (${(e as Error).message.slice(0, 120)}) — UN/LOCODE→basin rides the frozen alias baseline this run (X55.10)`);
  }
  const cutoff = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString();

  const { data: estimates } = await db.from("estimates").select("engine_version, outputs, created_at").gte("created_at", cutoff).order("created_at", { ascending: false }).limit(2000);
  const { data: fixtures } = await db.from("fixtures").select("rate, terms, fixed_on").not("fixed_on", "is", null).gte("fixed_on", cutoff.slice(0, 10)).limit(2000);
  stats.estimates_seen = estimates?.length ?? 0;
  stats.fixtures_seen = fixtures?.length ?? 0;

  const byLane = new Map<string, { breakevens: number[]; realized: number[] }>();
  for (const e of estimates ?? []) {
    const b = breakevenOf(e as EstimateForBias);
    if (!b) continue;
    const cur = byLane.get(b.lane) ?? { breakevens: [], realized: [] };
    cur.breakevens.push(b.breakeven);
    byLane.set(b.lane, cur);
  }
  for (const f of fixtures ?? []) {
    const r = realizedOf(f as { rate: { value?: number | null; unit?: string | null } | null; terms: { load_port?: string | null; disch_port?: string | null } | null });
    if (!r) continue;
    const cur = byLane.get(r.lane) ?? { breakevens: [], realized: [] };
    cur.realized.push(r.realized);
    byLane.set(r.lane, cur);
  }

  for (const [lane, { breakevens, realized }] of byLane) {
    if (realized.length < MIN_N || breakevens.length === 0) {
      stats.lanes_below_floor++;
      continue;
    }
    const be = median(breakevens);
    const bias = median(realized.map((r) => r / be - 1)) * 100;
    stats.pairs += realized.length;
    const { error } = await db.from("calibration_bias").upsert({
      trade_type: lane,
      window_days: WINDOW_DAYS,
      bias_pct: Math.round(bias * 1000) / 1000,
      n: realized.length,
      computed_at: new Date().toISOString(),
      engine_version: CALIBRATION_VERSION,
    });
    if (error) stats.errors.push(`${lane}: ${error.message}`);
    else stats.lanes_fitted++;
  }

  await appendAuditLog(db, "worker:calibration-fit", { version: CALIBRATION_VERSION, window_days: WINDOW_DAYS, stats });
  return stats;
}
