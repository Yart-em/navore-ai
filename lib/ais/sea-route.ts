/**
 * Vendor sea-routing — Datalastic /api/ext/route, behind a PERMANENT cache.
 *
 * Why this exists (2026-08-09): the baked routing grid is a 0.25° raster.
 * Rivers narrower than a cell are not water to it — Rosario sits 132 nm from
 * the nearest cell the grid believes in, so order 3's every leg was
 * unroutable and the board could not price. The vendor routes it at 4,852 nm
 * in half a second. Cross-validated where both work: Orlivka→Latakia is
 * 1,066 nm vendor vs 1,116 nm grid (4.5%).
 *
 * Why the cache is permanent and why this is NOT a wholesale substitution:
 * routing is called once per candidate (hundreds per run), the vendor costs
 * ~0.5 s per call over the wire, and the 175 s dest-capture stall taught this
 * codebase exactly what per-row network calls inside a 300 s invocation do.
 * Port-pair distances never change — a cached pair is bought once, ever,
 * shared by every order and every tenant. The in-process grid stays the hot
 * path; the vendor is the authority where the grid is blind, and the cache
 * makes the second ask free.
 *
 * The request always goes by COORDINATES. Their UN/LOCODE lookup knows fewer
 * ports than our gazetteer (UAORL: "From Port not found"), and coordinates
 * are the one currency every caller already holds. The identity-vs-
 * routability lesson (X42.33n) applies to vendors too.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export interface SeaRouteResult {
  distance_nm: number;
  distance_km: number | null;
  /** [lon, lat] pairs as the vendor returns them — stored for later corridor
   *  work (risk legs, chokepoint detection), not consumed today. */
  waypoints: [number, number][] | null;
  /** "cache" = no vendor call was spent; "datalastic" = bought just now. */
  source: "cache" | "datalastic";
  basis: string;
}

/** Round to 2 decimals (±0.6 nm) — close enough that two asks for the same
 *  berth share a row, far enough apart that distinct ports never collide. */
function keyPart(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
}

export function routeCacheKey(from: { lat: number; lon: number }, to: { lat: number; lon: number }): string {
  return `${keyPart(from.lat, from.lon)}|${keyPart(to.lat, to.lon)}`;
}

/**
 * Vendor-route a sea leg, cache-first. Distance never changes, so a hit is
 * final. On a fetch, BOTH directions are written — a sea route is symmetric
 * and the reverse ask is usually the same order's other leg.
 */
export async function vendorSeaRouteNm(
  db: SupabaseClient,
  from: { lat: number; lon: number },
  to: { lat: number; lon: number },
  opts: { fetchImpl?: typeof fetch; apiKey?: string } = {},
): Promise<SeaRouteResult | null> {
  const key = routeCacheKey(from, to);
  const { data: hit } = await db
    .from("sea_route_cache")
    .select("distance_nm, distance_km, waypoints")
    .eq("route_key", key)
    .maybeSingle();
  if (hit != null) {
    return {
      distance_nm: Number(hit.distance_nm),
      distance_km: hit.distance_km != null ? Number(hit.distance_km) : null,
      waypoints: (hit.waypoints as [number, number][] | null) ?? null,
      source: "cache",
      basis: `sea route ${Math.round(Number(hit.distance_nm)).toLocaleString()} nm — vendor-routed, cached (bought once, ever)`,
    };
  }

  const apiKey = opts.apiKey ?? process.env.DATALASTIC_API_KEY;
  if (!apiKey) return null; // not configured — the caller keeps its grid answer
  const f = opts.fetchImpl ?? fetch;
  const url =
    `https://api.datalastic.com/api/ext/route?api-key=${apiKey}` +
    `&lat_from=${from.lat}&lon_from=${from.lon}&lat_to=${to.lat}&lon_to=${to.lon}`;
  const res = await f(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`datalastic route ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const body = (await res.json()) as {
    meta?: { success?: boolean; message?: string };
    data?: { route?: { properties?: { total_dist?: number; total_dist_nm?: number }; geometry?: { coordinates?: [number, number][] } } };
  };
  if (body.meta?.success === false) throw new Error(`datalastic route: ${body.meta.message ?? "success=false"}`);
  const props = body.data?.route?.properties;
  const nm = props?.total_dist_nm;
  if (nm == null || !(nm > 0)) throw new Error("datalastic route: no total_dist_nm in the envelope — refusing to guess units");
  const km = props?.total_dist ?? null;
  const waypoints = body.data?.route?.geometry?.coordinates ?? null;

  // both directions, one purchase; conflicts are benign (same figure)
  const rows = [
    { route_key: key, from_lat: from.lat, from_lon: from.lon, to_lat: to.lat, to_lon: to.lon, distance_nm: nm, distance_km: km, waypoints },
    { route_key: routeCacheKey(to, from), from_lat: to.lat, from_lon: to.lon, to_lat: from.lat, to_lon: from.lon, distance_nm: nm, distance_km: km, waypoints },
  ];
  await db.from("sea_route_cache").upsert(rows, { onConflict: "route_key", ignoreDuplicates: true });

  return {
    distance_nm: nm,
    distance_km: km,
    waypoints,
    source: "datalastic",
    basis: `sea route ${Math.round(nm).toLocaleString()} nm — vendor-routed (Datalastic), now cached permanently`,
  };
}
