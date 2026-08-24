/**
 * X55.10 (X47.E2) — the ONE canonical read of the gazetteer `ports` table.
 * Port identity (names, coordinates, range membership) is the gazetteer's;
 * the routing artifact keeps exactly one job — ROUTABILITY (the baked graph,
 * isRoutingPortCode) — and its demoted port table rides as the static
 * code-alias baseline in artifact-port-baseline.ts.
 *
 * The whole table is paged in (PostgREST caps a request at its own ceiling —
 * the .limit(2000)-class truncation that saw an eighth of the world is the
 * defect this avoids, geo-match's loadCountryPorts carries the same scar
 * tissue). `loadGazetteer` re-reads after a minute when asked again; the sync
 * readers (gazetteerCached) hold the warmed snapshot for the process — a run
 * never sees the index change mid-flight, and the table changes at
 * gazetteer-seed pace, not run pace. STANDING REFRESH (X42.27): the gazetteer
 * re-seeds on UNECE's twice-yearly release by diff-upsert
 * (tools/gazetteer-load.ts) — identity answers follow the refreshed table on
 * the next warm; the artifact baseline stays FROZEN (it is the historical
 * alias record, not a living source).
 */

import { artifactBaselineByCode } from "./artifact-port-baseline";

/** One gazetteer row, geo pre-parsed. lat/lon null when the row carries no
 *  coordinates — identity known, never a point invented. */
export interface GazetteerRow {
  code: string;
  name: string | null;
  lat: number | null;
  lon: number | null;
}

export interface GazetteerPoint {
  code: string;
  name: string | null;
  lat: number;
  lon: number;
}

export interface GazetteerIndex {
  /** total rows read (the count is the truncation tripwire) */
  rows: number;
  /** every row, geo-less included, paged to the FULL table */
  list: GazetteerRow[];
  byCode: Map<string, GazetteerRow>;
  /** rows with coordinates — the membership/attribution pool */
  withCoords: GazetteerPoint[];
}

/** ports.geo is the PostGIS point string "(lon,lat)" — the same column shape
 *  resolve-place.ts's parseGeo reads (kept separate: importing it would cycle
 *  resolve-place → candidates → ranges → here). */
function parseGeo(geo: unknown): { lat: number; lon: number } | null {
  const m = typeof geo === "string" ? /^\((-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)\)$/.exec(geo) : null;
  return m ? { lon: Number(m[1]), lat: Number(m[2]) } : null;
}

/** Rows → the index. Pure — tests build fakes through this, never by hand. */
export function gazetteerIndexOf(rows: GazetteerRow[]): GazetteerIndex {
  const byCode = new Map<string, GazetteerRow>();
  const withCoords: GazetteerPoint[] = [];
  for (const r of rows) {
    byCode.set(r.code, r);
    if (r.lat != null && r.lon != null) withCoords.push({ code: r.code, name: r.name, lat: r.lat, lon: r.lon });
  }
  return { rows: rows.length, list: rows, byCode, withCoords };
}

/** The narrow slice of the client this needs — a fake in a test only has to
 *  implement these four calls (the loadCountryPorts convention, X42.21c). */
export interface GazetteerReader {
  from(table: string): {
    select(cols: string): {
      order(col: string, opts: { ascending: boolean }): {
        range(from: number, to: number): PromiseLike<{ data: unknown; error: { message: string } | null }>;
      };
    };
  };
}

const PORTS_PAGE = 1000;
const GAZETTEER_TTL_MS = 60_000;
let cache: { at: number; idx: GazetteerIndex } | null = null;

/** Test seam — a fresh fake db in the same process must not ride a stale index. */
export function __resetGazetteerCache() {
  cache = null;
}

/** Test seam — sync consumers (nearestPort, toRegion) read a warm index. */
export function __primeGazetteerCache(rows: GazetteerRow[]) {
  cache = { at: Date.now(), idx: gazetteerIndexOf(rows) };
}

/** The warm index, or null — sync consumers (the funnel's member coords, the
 *  lane's POL fallback, the calibration lane's code→name) read this; async
 *  entry points warm it with loadGazetteer first. */
export function gazetteerCached(): GazetteerIndex | null {
  return cache ? cache.idx : null;
}

/** The canonical gazetteer read: the FULL ports table, paged, TTL-cached. A
 *  read failure THROWS (the callers name it) — a partial gazetteer silently
 *  deciding identity is the defect class this module exists to kill. */
export async function loadGazetteer(db: GazetteerReader): Promise<GazetteerIndex> {
  const now = Date.now();
  if (cache && now - cache.at < GAZETTEER_TTL_MS) return cache.idx;
  const all: GazetteerRow[] = [];
  // MAX_PAGES is a runaway guard, not a horizon: the gazetteer is ~17.5k rows
  // and this allows 200k. A backend that ignored `range` would otherwise
  // return a full page forever and spin here (the loadCountryPorts lesson).
  const MAX_PAGES = 200;
  let page_i = 0;
  for (let from = 0; page_i < MAX_PAGES; from += PORTS_PAGE, page_i++) {
    const { data, error } = await db
      .from("ports").select("unlocode, name, geo")
      .order("unlocode", { ascending: true })
      .range(from, from + PORTS_PAGE - 1);
    if (error) throw new Error(`gazetteer read: ${error.message}`);
    const page = (data ?? []) as { unlocode: string; name: string | null; geo: unknown }[];
    for (const r of page) {
      const coords = parseGeo(r.geo);
      all.push({ code: r.unlocode, name: r.name ?? null, lat: coords?.lat ?? null, lon: coords?.lon ?? null });
    }
    if (page.length < PORTS_PAGE) break;
  }
  if (page_i >= MAX_PAGES) {
    throw new Error(`gazetteer read did not terminate after ${MAX_PAGES} pages — refusing a partial gazetteer rather than deciding identity on an eighth of the world`);
  }
  const idx = gazetteerIndexOf(all);
  cache = { at: now, idx };
  return idx;
}

/** code → coordinates: the gazetteer first (canonical identity), the demoted
 *  artifact baseline as the alias fallback for geo-less gazetteer rows (the
 *  baked position IS the same point). Null when neither knows it — never a
 *  guessed position. */
export function coordsForCode(idx: GazetteerIndex | null, code: string | null | undefined): { lat: number; lon: number } | null {
  if (!code) return null;
  const row = idx?.byCode.get(code);
  if (row && row.lat != null && row.lon != null) return { lat: row.lat, lon: row.lon };
  const baked = artifactBaselineByCode(code);
  return baked ? { lat: baked.lat, lon: baked.lon } : null;
}

/** code → name: same ladder as coordsForCode (the calibration lane maps
 *  UN/LOCODEs to basin names through it). */
export function nameForCode(idx: GazetteerIndex | null, code: string | null | undefined): string | null {
  if (!code) return null;
  const row = idx?.byCode.get(code);
  if (row?.name) return row.name;
  return artifactBaselineByCode(code)?.name ?? null;
}
