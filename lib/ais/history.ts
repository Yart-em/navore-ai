import type { SupabaseClient } from "@supabase/supabase-js";
import { nearestPort, SLOW_KN } from "./port-calls";
import { AisNotConfigured } from "./provider";

/**
 * X16.3 — voyage & history context: port-call reconstruction from
 * `GET /api/v0/vessel_history` (verified live 2026-07-28: 1 credit per
 * vessel-DAY; params uuid|mmsi|imo + days OR from/to, from→to capped at 30 d
 * per call by the vendor; data since 2021-08-10). Response:
 * `data.positions[]` = {lat, lon, speed, course, heading, destination,
 * last_position_epoch, last_position_UTC}, order newest-first in the example —
 * sorted here, never assumed.
 *
 * WINDOW-TIER DOCTRINE (SOW X16.3 — never fleet-wide):
 *   30–60 d  wave-1 candidates (the X16.6a willingness window)
 *   90 d     a repeat-trader pattern is the question
 *   365 d    near-fixture due diligence on a NAMED vessel
 * Backfilled port_calls are flagged `backfilled: true` (0061) — reconstructed,
 * not observed live. "Only position changes are stored (stationary vessels
 * may have gaps)" — a gap inside a stationary segment EXTENDS it; the segment
 * closes on movement or a different port, not on missing fixes.
 */

/** The window tiers, in days — the only windows this worker will pull. */
export const HISTORY_WINDOW_TIERS = { wave1: 45, repeat_trader: 90, near_fixture_dd: 365 } as const;
export type HistoryWindowTier = keyof typeof HISTORY_WINDOW_TIERS;

interface HistoryFix {
  lat: number;
  lon: number;
  speedKn: number | null;
  destinationText: string | null;
  observedAt: string;
}

const num = (x: unknown): number | null => {
  if (x == null || (typeof x === "string" && x.trim() === "")) return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};

function fixTime(d: Record<string, unknown>): string | null {
  const utc = d.last_position_UTC;
  if (typeof utc === "string" && utc.length >= 16) return utc;
  const epoch = num(d.last_position_epoch);
  return epoch != null && epoch > 946_684_800 ? new Date(epoch * 1000).toISOString() : null;
}

/** Pull the raw fix stream for one vessel over `days` (chunked at the
 *  vendor's 30-day from→to cap). Credits = days; named in the stats. */
async function fetchHistory(imo: number, days: number, now: Date): Promise<HistoryFix[]> {
  const apiKey = process.env.DATALASTIC_API_KEY;
  if (!apiKey) throw new AisNotConfigured("datalastic");
  const fixes: HistoryFix[] = [];
  for (let end = now.getTime(), left = days; left > 0; ) {
    const span = Math.min(left, 30);
    const to = new Date(end);
    const from = new Date(end - span * 86_400_000);
    const ymd = (d: Date) => d.toISOString().slice(0, 10);
    const res = await fetch(
      `https://api.datalastic.com/api/v0/vessel_history?api-key=${apiKey}&imo=${imo}&from=${ymd(from)}&to=${ymd(to)}`,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (res.status === 404) return fixes; // unseen by the network — free, honest empty
    if (!res.ok) throw new Error(`datalastic vessel_history ${res.status}: ${(await res.text()).slice(0, 120)}`);
    const payload = (await res.json()) as { data?: { positions?: Record<string, unknown>[] }; meta?: { success?: boolean } };
    if (payload.meta?.success === false || !Array.isArray(payload.data?.positions)) {
      throw new Error(`datalastic vessel_history: malformed or failed envelope (meta.success=${payload.meta?.success ?? "absent"})`);
    }
    for (const d of payload.data.positions) {
      const lat = num(d.lat);
      const lon = num(d.lon);
      const at = fixTime(d);
      if (lat == null || lon == null || !at) continue; // an unreadable fix is dropped, never invented
      fixes.push({
        lat, lon,
        speedKn: num(d.speed),
        destinationText: typeof d.destination === "string" && d.destination.trim() ? d.destination.trim() : null,
        observedAt: at,
      });
    }
    end = from.getTime();
    left -= span;
  }
  fixes.sort((a, b) => a.observedAt.localeCompare(b.observedAt)); // vendor order never assumed
  return fixes;
}

export interface ReconstructedCall {
  imo: number;
  port: string;
  first_seen_at: string;
  last_seen_at: string;
  departed_at: string | null;
  fixes_count: number;
}

/**
 * Dwell reconstruction: a stationary segment = consecutive slow fixes near the
 * SAME routing port (nearestPort ≤ 15 NM, same radius as the live worker's
 * inferCall). A segment closes on a fast fix or a fix near a different port —
 * departed_at is the first non-qualifying fix; a segment still open at the
 * window's end has departed_at null.
 */
export function reconstructCalls(imo: number, fixes: HistoryFix[]): ReconstructedCall[] {
  const calls: ReconstructedCall[] = [];
  let cur: ReconstructedCall | null = null;
  const close = (departedAt: string | null) => {
    if (!cur) return;
    cur.departed_at = departedAt;
    calls.push(cur);
    cur = null;
  };
  for (const f of fixes) {
    const slow = (f.speedKn ?? 99) < SLOW_KN;
    const near = slow ? nearestPort(f.lat, f.lon) : null;
    if (near && cur && near.code === cur.port) {
      cur.last_seen_at = f.observedAt;
      cur.fixes_count++;
    } else if (near) {
      close(cur ? cur.last_seen_at : null); // port hop: previous segment ended at its last sighting
      cur = { imo, port: near.code, first_seen_at: f.observedAt, last_seen_at: f.observedAt, departed_at: null, fixes_count: 1 };
    } else {
      close(f.observedAt); // underway or off every port — she left
    }
  }
  close(null); // still there at window end — an OPEN call
  return calls;
}

export interface HistoryBackfillStats {
  imo: number;
  tier: HistoryWindowTier;
  days: number;
  credits_spent: number;
  fixes_read: number;
  calls_reconstructed: number;
  calls_inserted: number;
  calls_skipped_overlap: number;
  destinations_seen: number;
  errors: string[];
}

/**
 * Backfill one vessel's port calls over a window tier. Live-observed calls
 * WIN: a reconstructed call overlapping an existing imo+port row (time-wise)
 * is skipped, never duplicated.
 */
export async function runHistoryBackfill(
  db: SupabaseClient,
  imo: number,
  tier: HistoryWindowTier,
  opts?: { now?: Date },
): Promise<HistoryBackfillStats> {
  const days = HISTORY_WINDOW_TIERS[tier];
  const now = opts?.now ?? new Date();
  const stats: HistoryBackfillStats = {
    imo, tier, days, credits_spent: days, fixes_read: 0,
    calls_reconstructed: 0, calls_inserted: 0, calls_skipped_overlap: 0,
    destinations_seen: 0, errors: [],
  };

  const fixes = await fetchHistory(imo, days, now);
  stats.fixes_read = fixes.length;
  stats.destinations_seen = new Set(fixes.map((f) => f.destinationText).filter(Boolean)).size;
  const calls = reconstructCalls(imo, fixes);
  stats.calls_reconstructed = calls.length;

  for (const c of calls) {
    // overlap test: an existing call for the same vessel at the same port
    // whose [first_seen, departed||now] window intersects the reconstruction
    const { data: existing, error } = await db.from("port_calls")
      .select("id")
      .eq("imo", c.imo)
      .eq("port", c.port)
      .lte("first_seen_at", c.last_seen_at)
      .or(`departed_at.is.null,departed_at.gte.${c.first_seen_at}`)
      .limit(1);
    if (error) { stats.errors.push(`overlap check ${c.port}: ${error.message}`); continue; }
    if ((existing ?? []).length > 0) { stats.calls_skipped_overlap++; continue; }
    const { error: iErr } = await db.from("port_calls").insert({
      imo: c.imo,
      port: c.port,
      first_seen_at: c.first_seen_at,
      last_seen_at: c.last_seen_at,
      departed_at: c.departed_at,
      fixes_count: c.fixes_count,
      backfilled: true,
      source: "datalastic_history",
      inferred_note: `reconstructed from a ${days} d vessel_history pull (dwell logic: slow <${SLOW_KN} kn near the port) — backfilled, not observed live`,
    });
    if (iErr) stats.errors.push(`insert ${c.port}: ${iErr.message}`);
    else stats.calls_inserted++;
  }
  return stats;
}
