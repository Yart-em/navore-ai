import type { SupabaseClient } from "@supabase/supabase-js";
import { nearestPort, SLOW_KN, warmPortCallIndex } from "./port-calls";
import { AisNotConfigured } from "./provider";
import { vendorFetch } from "./vendor-pool";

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
 *  vendor's 30-day from→to cap, chunks DISJOINT — a shared boundary day would
 *  be returned twice and billed twice). Returns the fixes plus the BILLED
 *  day-credits (a 404 chunk is free) and any truncation note. */
async function fetchHistory(imo: number, days: number, now: Date): Promise<{ fixes: HistoryFix[]; billedDays: number; truncatedNote: string | null }> {
  const apiKey = process.env.DATALASTIC_API_KEY;
  if (!apiKey) throw new AisNotConfigured("datalastic");
  const fixes: HistoryFix[] = [];
  let billedDays = 0;
  let truncatedNote: string | null = null;
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  for (let end = now.getTime(), left = days, chunk = 1; left > 0; chunk++) {
    const span = Math.min(left, 30);
    const to = new Date(end);
    const from = new Date(end - span * 86_400_000);
    const res = await vendorFetch(
      `https://api.datalastic.com/api/v0/vessel_history?api-key=${apiKey}&imo=${imo}&from=${ymd(from)}&to=${ymd(to)}`,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (res.status === 404) {
      // free — but a MID-WINDOW 404 means the vendor's coverage stops here;
      // silently returning the recent slice would label a 31-day pull "90 d"
      if (chunk > 1) truncatedNote = `history truncated: the vendor has no coverage before ${ymd(to)} (404 on chunk ${chunk}) — the pull covers less than the ${days} d tier`;
      break;
    }
    if (!res.ok) throw new Error(`datalastic vessel_history ${res.status}: ${(await res.text()).slice(0, 120)}`);
    billedDays += span;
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
    end = from.getTime() - 86_400_000; // the next chunk ends the day BEFORE this one starts
    left -= span;
  }
  fixes.sort((a, b) => a.observedAt.localeCompare(b.observedAt)); // vendor order never assumed
  return { fixes, billedDays, truncatedNote };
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
 * SAME routing port (nearestPort ≤ 25 NM, same radius as the live worker's
 * inferCall). A segment closes on a fast fix or a fix near a different port —
 * departed_at is the first non-qualifying fix; a segment still open at the
 * window's end has departed_at null.
 *
 * X23.5: segments at the SAME port merge when the gap between them is ≤ 36 h —
 * a ship swinging at anchor crosses 1 kn repeatedly and a naive segmenter
 * fragments one call into several (live: 3 calls found before the merge, 20 after).
 */
export function reconstructCalls(imo: number, fixes: HistoryFix[]): ReconstructedCall[] {
  const raw: ReconstructedCall[] = [];
  let cur: ReconstructedCall | null = null;
  const close = (departedAt: string | null) => {
    if (!cur) return;
    cur.departed_at = departedAt;
    raw.push(cur);
    cur = null;
  };
  for (const f of fixes) {
    if (f.speedKn == null) continue; // speed unreported — the fix neither extends nor closes a segment (inventing 99 kn would fabricate a departure)
    const slow = f.speedKn < SLOW_KN;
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

  // X23.5 merge pass: same port, gap ≤ 36 h between the previous segment's end
  // and the next's start → ONE call (anchorage drift, not two calls)
  const MERGE_GAP_MS = 36 * 3_600_000;
  const merged: ReconstructedCall[] = [];
  for (const c of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.port === c.port && (Date.parse(c.first_seen_at) - Date.parse(prev.last_seen_at)) <= MERGE_GAP_MS) {
      prev.last_seen_at = c.last_seen_at;
      prev.departed_at = c.departed_at;
      prev.fixes_count += c.fixes_count;
    } else {
      merged.push({ ...c });
    }
  }
  return merged;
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
    imo, tier, days, credits_spent: 0, fixes_read: 0,
    calls_reconstructed: 0, calls_inserted: 0, calls_skipped_overlap: 0,
    destinations_seen: 0, errors: [],
  };

  const { fixes, billedDays, truncatedNote } = await fetchHistory(imo, days, now);
  stats.credits_spent = billedDays; // the BILLED day-credits — 404 chunks are free, stated honestly
  if (truncatedNote) stats.errors.push(truncatedNote);
  stats.fixes_read = fixes.length;
  stats.destinations_seen = new Set(fixes.map((f) => f.destinationText).filter(Boolean)).size;
  // X55.10: call attribution runs over the gazetteer's port set — warm it
  // once per backfill; a failed warm is named and the reconstruction reports
  // zero calls rather than crediting the demoted artifact's world
  if (fixes.length) {
    try {
      await warmPortCallIndex(db);
    } catch (e) {
      stats.errors.push(`gazetteer warm failed (${(e as Error).message.slice(0, 120)}) — no calls reconstructed this run (X55.10)`);
      return stats;
    }
  }
  const calls = reconstructCalls(imo, fixes);
  stats.calls_reconstructed = calls.length;
  // what the pull ACTUALLY covers — never the tier label on a truncated window
  const coveredDays = fixes.length ? Math.max(1, Math.round((now.getTime() - Date.parse(fixes[0].observedAt)) / 86_400_000)) : 0;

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
      inferred_note: `reconstructed from a ${coveredDays} d vessel_history pull${truncatedNote ? ` (${days} d tier, truncated — vendor coverage stops early)` : ""} (dwell logic: slow <${SLOW_KN} kn near the port) — backfilled, not observed live`,
    });
    if (iErr) stats.errors.push(`insert ${c.port}: ${iErr.message}`);
    else stats.calls_inserted++;
  }
  return stats;
}

/* ── X44.11: the area-willingness vendor walk ─────────────────────────── */

export interface AreaWalkResult {
  /** newest fix INSIDE the area (port-stay speed for call areas, any
   *  position for corridors) — null after a full clean walk */
  hitAt: string | null;
  hitEvidence: { lat: number; lon: number; speedKn: number | null; at: string; box: string } | null;
  /** the interval actually walked (never claimed beyond what was fetched) */
  walkedFrom: string;
  walkedTo: string;
  billedDays: number;
  truncatedNote: string | null;
}

/**
 * Month-by-month BACKWARD walk with early exit (X44.11): a hull that called
 * the area recently costs 1–2 chunks; only a genuine never-there burns the
 * window. Call areas hit on port-stay speed (<1.5 kn) inside a port box;
 * transit corridors hit on ANY position inside the bbox.
 */
export async function walkAreaPresence(
  imo: number,
  area: {
    type: "call" | "transit";
    port_boxes?: Record<string, [number, number, number, number]>;
    bbox?: [number, number, number, number];
  },
  months: number,
  opts: { now?: Date; deadlineMs?: number } = {},
): Promise<AreaWalkResult> {
  const apiKey = process.env.DATALASTIC_API_KEY;
  if (!apiKey) throw new AisNotConfigured("datalastic");
  const now = opts.now ?? new Date();
  const deadline = opts.deadlineMs ?? Number.POSITIVE_INFINITY;
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const boxes: [string, [number, number, number, number]][] = area.type === "transit"
    ? (area.bbox ? [["corridor", area.bbox]] : [])
    : Object.entries(area.port_boxes ?? {});
  const inB = (lat: number, lon: number, [a, b, c, d]: [number, number, number, number]) =>
    lat >= a && lat <= b && lon >= c && lon <= d;

  let billedDays = 0;
  let truncatedNote: string | null = null;
  let walkedFrom = ymd(now);
  const walkedTo = ymd(now);
  let end = now.getTime();
  for (let m = 0; m < months; m++) {
    if (Date.now() >= deadline) {
      truncatedNote = `walk stopped by the time budget after ${m} month(s) — coverage is ${walkedFrom}..${walkedTo}, never claimed beyond it`;
      break;
    }
    const from = new Date(end - 30 * 86_400_000);
    const to = new Date(end);
    const res = await vendorFetch(
      `https://api.datalastic.com/api/v0/vessel_history?api-key=${apiKey}&imo=${imo}&from=${ymd(from)}&to=${ymd(to)}`,
      { signal: AbortSignal.timeout(30_000) },
    );
    if (res.status === 404) {
      if (m > 0) truncatedNote = `vendor coverage stops before ${ymd(to)} (404) — the walk covers ${walkedFrom}..${walkedTo}, less than the ${months}-month ask`;
      break;
    }
    if (!res.ok) throw new Error(`datalastic vessel_history ${res.status}: ${(await res.text()).slice(0, 120)}`);
    billedDays += 30;
    walkedFrom = ymd(from);
    const payload = (await res.json()) as { data?: { positions?: Record<string, unknown>[] }; meta?: { success?: boolean } };
    if (payload.meta?.success === false || !Array.isArray(payload.data?.positions)) {
      throw new Error(`datalastic vessel_history: malformed envelope (meta.success=${payload.meta?.success ?? "absent"})`);
    }
    // newest-first within the chunk so the EARLIEST exit returns the NEWEST hit
    const rows = payload.data.positions
      .map((d) => ({
        lat: Number(d.lat), lon: Number(d.lon),
        speedKn: Number.isFinite(Number(d.speed)) ? Number(d.speed) : null,
        at: typeof d.last_position_UTC === "string" ? d.last_position_UTC : null,
      }))
      .filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon) && r.at != null)
      .sort((a, b) => (b.at as string).localeCompare(a.at as string));
    for (const r of rows) {
      for (const [name, box] of boxes) {
        if (!inB(r.lat, r.lon, box)) continue;
        if (area.type === "call" && r.speedKn != null && r.speedKn >= 1.5) continue; // passing, not calling
        return {
          hitAt: r.at as string,
          hitEvidence: { lat: r.lat, lon: r.lon, speedKn: r.speedKn, at: r.at as string, box: name },
          walkedFrom, walkedTo, billedDays, truncatedNote,
        };
      }
    }
    end = from.getTime() - 86_400_000;
  }
  return { hitAt: null, hitEvidence: null, walkedFrom, walkedTo, billedDays, truncatedNote };
}
