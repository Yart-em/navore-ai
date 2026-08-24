import { supabaseAdmin } from "@/lib/supabase-admin";
import type { SignalDelta } from "@/lib/engine/signals/model";

/**
 * Signals data feeds (SOW F7 inputs): dated, sourced deltas that feed impact
 * decomposition. Internal truth only — own snapshots, own insurance quotes,
 * own evidence counts. External feeds (oil futures, Baltic indices, FFA
 * curve) are procurement items; this module returns what exists and says so.
 */

export interface FeedResult {
  feed: "cell_trend" | "insurance_trend" | "cargo_tonnage_ratio" | "oil_brent" | "oil_wti" | "model_hit_rate" | "pressure" | "nego_lead";
  scope: string;
  payload: Record<string, unknown>;
  as_of: string;
}

/** w/w cell-level delta from our own published snapshots (latest vs ~7d back).
 *  X55.6: legacy plane, repoint pending — the w/w delta needs a DATED per-cell
 *  level series; signals_models is the current fit only (upsert per cell,
 *  history lives in audit), and no released-plane level series exists yet. */
export async function cellTrendFeeds(): Promise<FeedResult[]> {
  const db = supabaseAdmin();
  const { data } = await db
    .from("market_index_snapshots")
    .select("market_cell_id, computed_at, level, n_observations")
    .eq("is_published", true)
    .order("computed_at", { ascending: false })
    .limit(2000);
  const byCell = new Map<number, { level: number; at: string; n: number }[]>();
  for (const r of data ?? []) {
    const list = byCell.get(r.market_cell_id as number) ?? [];
    list.push({ level: r.level as number, at: r.computed_at as string, n: r.n_observations as number });
    byCell.set(r.market_cell_id as number, list);
  }
  const out: FeedResult[] = [];
  for (const [cellId, rows] of byCell) {
    rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const latest = rows[0];
    const weekAgo = rows.find((r) => Date.parse(latest.at) - Date.parse(r.at) >= 6 * 86400_000);
    if (!latest || !weekAgo || !weekAgo.level) continue;
    const pct = ((latest.level - weekAgo.level) / weekAgo.level) * 100;
    out.push({
      feed: "cell_trend",
      scope: String(cellId),
      payload: { level: latest.level, week_ago: weekAgo.level, delta_pct: Math.round(pct * 100) / 100, n_observations: latest.n },
      as_of: latest.at.slice(0, 10),
    });
  }
  return out;
}

/** Insurance premium trend per JWC zone (latest vs previous quote). */
export async function insuranceTrendFeeds(): Promise<FeedResult[]> {
  const db = supabaseAdmin();
  const { data } = await db
    .from("insurance_context")
    .select("jwc_area, war_risk_ap_pct, quote_date")
    .order("quote_date", { ascending: false })
    .limit(200);
  const byZone = new Map<string, { pct: number; date: string }[]>();
  for (const r of data ?? []) {
    const list = byZone.get(r.jwc_area as string) ?? [];
    list.push({ pct: r.war_risk_ap_pct as number, date: r.quote_date as string });
    byZone.set(r.jwc_area as string, list);
  }
  const out: FeedResult[] = [];
  for (const [zone, rows] of byZone) {
    if (rows.length < 2) continue;
    const [latest, prev] = rows;
    const delta_pp = latest.pct - prev.pct;
    out.push({
      feed: "insurance_trend",
      scope: zone,
      payload: { ap_pct: latest.pct, previous_pct: prev.pct, delta_pp: Math.round(delta_pp * 10000) / 10000 },
      as_of: latest.date,
    });
  }
  return out;
}

/** Cargo-order vs open-tonnage balance per vessel class (demand pressure). */
export async function cargoTonnageFeeds(): Promise<FeedResult[]> {
  const db = supabaseAdmin();
  const { count: cargo } = await db.from("evidence").select("*", { count: "exact", head: true }).eq("fact_type", "cargo_order").eq("quarantined", false);
  const { count: tonnage } = await db.from("evidence").select("*", { count: "exact", head: true }).eq("fact_type", "open_tonnage").eq("quarantined", false);
  const ratio = tonnage ? (cargo ?? 0) / tonnage : null;
  return [
    {
      feed: "cargo_tonnage_ratio",
      scope: "global",
      payload: {
        cargo_orders: cargo ?? 0,
        open_tonnage: tonnage ?? 0,
        ratio: ratio != null ? Math.round(ratio * 1000) / 1000 : null,
        note: "own-ledger counts; below min-n this is direction, not a forecast",
      },
      as_of: new Date().toISOString().slice(0, 10),
    },
  ];
}

/** Feeds as SignalDelta[] for decomposition (internal truth only). */
export function feedsToDeltas(feeds: FeedResult[]): SignalDelta[] {
  const out: SignalDelta[] = [];
  for (const f of feeds) {
    if (f.feed === "cell_trend" && typeof f.payload.delta_pct === "number") {
      out.push({
        id: `cell_trend:${f.scope}`,
        label: `cell ${f.scope} ${f.payload.delta_pct >= 0 ? "+" : ""}${f.payload.delta_pct}% w/w`,
        delta: f.payload.delta_pct,
        unit: "pct_cell_rate",
        source: `market_index_snapshots ${f.as_of}`,
      });
    }
    // insurance_trend feeds the x.warAp line directly (F8), not a Δ$/mt signal here
  }
  return out;
}
