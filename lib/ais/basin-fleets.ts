/**
 * X44.7 — PERSISTENT BASIN FLEETS: the book of the usual suspects. The
 * sweep discovers PRESENCE; the book supplies IDENTITY and HISTORY. Every
 * hull observed inside a watched circle accrues membership from the position
 * write paths (no cron): first/last seen + sighting count + statics state.
 * Newcomers are the sweep-vs-book diff — they queue for one-time statics;
 * members join the standing watch. Being in the book IS willingness
 * evidence ("does she trade the Danube" = in the book, with sightings).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { greatCircleNm } from "@/lib/engine/routing/geodesy";

export interface BasinMembership {
  basin_key: string;
  imo: number;
  first_seen: string;
  last_seen: string;
  sightings: number;
  statics_state: "unknown" | "sized" | "vendor_miss";
}

/** The watched circles, cached per process for a minute (the doctrine table
 *  changes by the day, the read path runs by the thousand). */
let geomCache: { at: number; rows: { key: string; lat: number; lon: number; radius_nm: number }[] } | null = null;

async function watchedCircles(db: SupabaseClient): Promise<{ key: string; lat: number; lon: number; radius_nm: number }[]> {
  if (geomCache && Date.now() - geomCache.at < 60_000) return geomCache.rows;
  const { data, error } = await db
    .from("sweep_geometry")
    .select("key, lat, lon, radius_nm")
    .eq("enabled", true)
    .limit(500);
  if (error) throw new Error(`basin circles read: ${error.message}`);
  geomCache = { at: Date.now(), rows: (data ?? []) as never };
  return geomCache.rows;
}

/** Which watched circle contains the point — nearest centre wins on overlap. */
export async function basinForPoint(
  db: SupabaseClient,
  lat: number,
  lon: number,
): Promise<string | null> {
  const circles = await watchedCircles(db);
  let best: { key: string; d: number } | null = null;
  for (const c of circles) {
    const d = greatCircleNm([lat, lon], [c.lat, c.lon]);
    if (d <= c.radius_nm && (!best || d < best.d)) best = { key: c.key, d };
  }
  return best?.key ?? null;
}

/**
 * Record one observation per hull per position write. Bulk-oriented: the
 * caller groups by basin; first_seen never moves, last_seen always does,
 * sightings increments. Returns the NEWCOMER imos (first sighting in this
 * basin — the one-time statics queue reads them).
 */
export async function recordBasinPresence(
  db: SupabaseClient,
  observations: { imo: number; basin: string; at: string }[],
): Promise<{ newcomers: number[]; errors: string[] }> {
  const errors: string[] = [];
  const newcomers: number[] = [];
  if (!observations.length) return { newcomers, errors };
  const byBasin = new Map<string, { imo: number; at: string }[]>();
  for (const o of observations) {
    const arr = byBasin.get(o.basin) ?? [];
    arr.push(o);
    byBasin.set(o.basin, arr);
  }
  for (const [basin, list] of byBasin) {
    const imos = [...new Set(list.map((o) => o.imo))];
    const { data: existing, error: rErr } = await db
      .from("basin_fleets")
      .select("imo, sightings")
      .eq("basin_key", basin)
      .in("imo", imos);
    if (rErr) { errors.push(`basin_fleets read ${basin}: ${rErr.message}`); continue; }
    const seen = new Map((existing ?? []).map((r) => [r.imo as number, r.sightings as number]));
    const now = new Date().toISOString();
    const rows = imos.map((imo) => {
      const at = list.filter((o) => o.imo === imo).map((o) => o.at).sort().reverse()[0] ?? now;
      const prior = seen.get(imo);
      if (prior == null) newcomers.push(imo);
      return {
        basin_key: basin,
        imo,
        first_seen: at,           // insert-only field; the update path never touches it
        last_seen: at,
        sightings: (prior ?? 0) + 1,
      };
    });
    // split: newcomers insert, members update (first_seen is immutable)
    const inserts = rows.filter((r) => !seen.has(r.imo));
    const updates = rows.filter((r) => seen.has(r.imo));
    if (inserts.length) {
      const { error } = await db.from("basin_fleets").insert(inserts);
      if (error) errors.push(`basin_fleets insert ${basin}: ${error.message}`);
    }
    for (const u of updates) {
      const { error } = await db
        .from("basin_fleets")
        .update({ last_seen: u.last_seen, sightings: u.sightings })
        .eq("basin_key", basin)
        .eq("imo", u.imo);
      if (error) errors.push(`basin_fleets update ${basin}/${u.imo}: ${error.message}`);
    }
  }
  return { newcomers, errors };
}

/** The seat's read: who trades this basin — statics joined, longest-tenured
 *  and most-seen first. classFilter matches vessels.vessel_class. */
export async function basinFleetRead(
  db: SupabaseClient,
  basin: string,
  opts: { vesselClass?: string; limit?: number } = {},
): Promise<{ members: (BasinMembership & { name: string | null; dwt: number | null; vessel_class: string | null; operator: string | null })[]; total: number }> {
  const limit = Math.min(opts.limit ?? 200, 500);
  const { data: rows, error } = await db
    .from("basin_fleets")
    .select("imo, first_seen, last_seen, sightings, statics_state")
    .eq("basin_key", basin)
    .order("sightings", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`basin_fleet_read: ${error.message}`);
  const imos = (rows ?? []).map((r) => r.imo as number);
  const vesselByImo = new Map<number, Record<string, unknown>>();
  for (let i = 0; i < imos.length; i += 200) {
    const { data: vs, error: vErr } = await db
      .from("vessels")
      .select("imo, name, dwt, vessel_class, type_specific")
      .in("imo", imos.slice(i, i + 200));
    if (vErr) throw new Error(`basin_fleet_read vessels: ${vErr.message}`);
    for (const v of vs ?? []) vesselByImo.set(v.imo as number, v as never);
  }
  const members = (rows ?? [])
    .map((r) => {
      const v = vesselByImo.get(r.imo as number);
      return {
        basin_key: basin,
        imo: r.imo as number,
        first_seen: r.first_seen as string,
        last_seen: r.last_seen as string,
        sightings: r.sightings as number,
        statics_state: (r.statics_state as BasinMembership["statics_state"]) ?? "unknown",
        name: (v?.name as string | null) ?? null,
        dwt: (v?.dwt as number | null) ?? null,
        vessel_class: (v?.vessel_class as string | null) ?? null,
        operator: null, // the operator link rides vessel_ownership when present (joined by callers needing it)
      };
    })
    .filter((m) => !opts.vesselClass || m.vessel_class === opts.vesselClass);
  return { members, total: members.length };
}
