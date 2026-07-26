/**
 * The feeds that make the market plane pay rent (Market-Execution-SOW X4.2 /
 * X4.3): per-route nego-lead and per-lane pressure, computed from RELEASED
 * market rows — market-wide truth, not own-inbox counts.
 *
 * DB-gathering layer over the pure cores (`computeNegoLead`, `pressureRatio`)
 * — the pure functions are what tests and the eval harness score.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";
import { resolveRegion } from "@/lib/market-cells";
import { computeNegoLead, type NegoLead } from "@/lib/signals/nego-lead";
import type { FeedResult } from "@/lib/signals/feeds";

/** X4.3: cargo-count / tonnage-count. Null with no supply side — never ÷0. */
export function pressureRatio(cargoes: number, tonnage: number): number | null {
  if (tonnage <= 0) return null;
  return Math.round((cargoes / tonnage) * 1000) / 1000;
}

/** Honest small-n note — a ratio over 4 rows is direction, not a forecast. */
export function pressureNote(cargoes: number, tonnage: number): string {
  const n = cargoes + tonnage;
  return n < 10
    ? `market-wide counts (released plane), n=${n} — direction, not a forecast`
    : `market-wide counts (released plane), n=${n}`;
}

/** X4.3 per-lane pressure: cargo stems vs open tonnage, both from the released plane. */
export async function pressureFeeds(): Promise<FeedResult[]> {
  const db = supabaseAdmin();
  const [{ data: cargoes }, { data: tonnage }, { data: lanes }] = await Promise.all([
    db.from("market_cargoes").select("load_port, disch_port").eq("is_released", true).limit(5000),
    db.from("market_tonnage").select("open_port, vessel_class").eq("is_released", true).limit(5000),
    db.from("market_cell_lanes").select("market_cell_id, vessel_class, load_region, disch_region"),
  ]);

  const out: FeedResult[] = [];
  for (const l of lanes ?? []) {
    const cargN = (cargoes ?? []).filter(
      (c) => resolveRegion(c.load_port as string) === l.load_region && resolveRegion(c.disch_port as string) === l.disch_region,
    ).length;
    const tonN = (tonnage ?? []).filter(
      (t) =>
        resolveRegion(t.open_port as string) === l.load_region &&
        (!t.vessel_class || String(t.vessel_class).toLowerCase() === String(l.vessel_class).toLowerCase()),
    ).length;
    if (cargN + tonN === 0) continue;
    out.push({
      feed: "pressure",
      scope: String(l.market_cell_id),
      payload: {
        lane: `${l.vessel_class} ${l.load_region}→${l.disch_region}`,
        cargoes: cargN,
        tonnage: tonN,
        ratio: pressureRatio(cargN, tonN),
        note: pressureNote(cargN, tonN),
      },
      as_of: new Date().toISOString().slice(0, 10),
    });
  }
  return out;
}

/** X4.2 per-route nego-lead: live firm counters (3h plane) vs last done (12h plane). */
export async function negoLeadFeeds(): Promise<(FeedResult & { lead?: NegoLead })[]> {
  const db = supabaseAdmin();
  const [{ data: negos }, { data: dones }] = await Promise.all([
    db.from("market_negos").select("load_port, disch_port, size_class, levels, last_event_at").eq("is_released", true).limit(1000),
    db.from("market_fixtures").select("load_port, disch_port, rate_value, released_at").eq("is_released", true).not("rate_value", "is", null).limit(1000),
  ]);

  const out: (FeedResult & { lead?: NegoLead })[] = [];
  for (const n of negos ?? []) {
    const levels = ((n.levels ?? []) as { value?: number; occurred_at?: string }[])
      .filter((l) => typeof l.value === "number" && l.occurred_at)
      .map((l) => ({ value: l.value as number, at: String(l.occurred_at) }));
    const routeDones = (dones ?? [])
      .filter((d) => d.load_port === n.load_port && d.disch_port === n.disch_port)
      .sort((a, b) => String(b.released_at).localeCompare(String(a.released_at)));
    const lastDone = routeDones.length
      ? { value: routeDones[0].rate_value as number, at: String(routeDones[0].released_at) }
      : null;
    const lead = computeNegoLead(levels, lastDone);
    out.push({
      feed: "nego_lead",
      scope: `${n.load_port}→${n.disch_port}|${n.size_class}`,
      payload: {
        load_port: n.load_port,
        disch_port: n.disch_port,
        size_class: n.size_class,
        ...lead,
      },
      as_of: String(n.last_event_at).slice(0, 10),
      lead,
    });
  }
  return out;
}
