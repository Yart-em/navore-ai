import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

/**
 * Signals backtest evaluation (SOW F7): open predictions meet realized
 * fixtures. A hit is honest: |realized − predicted| ≤ error band. The hit
 * rate per model version over the window lands as a feed — the "68% hit rate
 * last quarter" line in a stance is now data, not marketing.
 */

export interface EvalStats {
  open_predictions: number;
  evaluated: number;
  hits: number;
  hit_rate_90d: number | null;
  n_evaluated_90d: number;
  errors: string[];
}

/** Honest hit: realized inside the band, or miss. Never a shrug. The tiny
 * epsilon is a representational guard for binary doubles (|23.7−24.0| comes
 * out 0.3000000000000007), NOT slack — it is ~1e-15 of the level's magnitude. */
export function isHit(predictedLevel: number, band: number, realizedLevel: number): boolean {
  const eps = Number.EPSILON * Math.max(1, Math.abs(predictedLevel), Math.abs(realizedLevel));
  return Math.abs(realizedLevel - predictedLevel) <= band + eps;
}

const WINDOW_DAYS = 90;

export async function runBacktestEval(): Promise<EvalStats> {
  const db = supabaseAdmin();
  const stats: EvalStats = { open_predictions: 0, evaluated: 0, hits: 0, hit_rate_90d: null, n_evaluated_90d: 0, errors: [] };

  const { data: open, error } = await db
    .from("signals_predictions")
    .select("id, market_cell_id, predicted_level, error_band_usd_mt, predicted_at, model_version")
    .is("evaluated_at", null)
    .order("predicted_at", { ascending: true })
    .limit(200);
  if (error) throw new Error(`open predictions fetch: ${error.message}`);
  stats.open_predictions = open?.length ?? 0;

  for (const p of open ?? []) {
    // realized level for the cell: latest published snapshot after prediction
    // X55.6: legacy plane, repoint pending — "realized AFTER predicted_at"
    // needs a dated per-cell level series; signals_models is the current fit
    // only (upsert, no history), and the open predictions were made against
    // this plane's levels, so a mixed-source evaluation would grade one
    // plane's forecast by another plane's answer.
    const { data: snap } = await db
      .from("market_index_snapshots")
      .select("level")
      .eq("market_cell_id", p.market_cell_id)
      .eq("is_published", true)
      .gt("computed_at", p.predicted_at)
      .order("computed_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!snap?.level) continue; // no realized level yet — prediction stays open, no fake evaluation
    const hit = isHit(p.predicted_level as number, p.error_band_usd_mt as number, snap.level as number);
    const { error: upErr } = await db
      .from("signals_predictions")
      .update({ realized_level: snap.level, hit, evaluated_at: new Date().toISOString() })
      .eq("id", p.id);
    if (upErr) {
      stats.errors.push(`${p.id}: ${upErr.message}`);
      continue;
    }
    stats.evaluated++;
    if (hit) stats.hits++;
  }

  // hit rate over the window, per model version (all versions pooled for v1)
  const cutoff = new Date(Date.now() - WINDOW_DAYS * 86400_000).toISOString();
  const { data: window } = await db
    .from("signals_predictions")
    .select("hit, model_version")
    .not("evaluated_at", "is", null)
    .gte("evaluated_at", cutoff);
  const evaluated = window ?? [];
  stats.n_evaluated_90d = evaluated.length;
  if (evaluated.length >= 10) {
    const hits = evaluated.filter((r) => r.hit === true).length;
    stats.hit_rate_90d = Math.round((hits / evaluated.length) * 1000) / 1000;
    // publish as a feed — the stance's hit-rate claim now has a source
    await db.from("signals_feeds").upsert({
      feed: "model_hit_rate",
      scope: "signals-v0",
      payload: { hit_rate: stats.hit_rate_90d, n: evaluated.length, window_days: WINDOW_DAYS, note: "predictions vs realized snapshots, own ledger" },
      as_of: new Date().toISOString().slice(0, 10),
    }, { onConflict: "feed,scope,as_of" });
  }

  await appendAuditLog(db, "worker:backtest-eval", { stats });
  return stats;
}
