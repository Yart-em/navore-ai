/**
 * X42.21(c) — geographic area matching for open positions. The defect it
 * replaces: a naive text compare that passed NULL positions and excluded
 * hulls sitting 50 nm from the load port (CASABLANCA vs "Jorf Lasfar",
 * "MOROCCO" vs its own country). The resolution ladder, both sides:
 *
 *   1. the demoted artifact alias index (matchPortCode — a port is its code;
 *      X55.10: the data is artifact-port-baseline.ts, never a live artifact read);
 *   2. the X2.6 range grammar (matchRange → gazetteer member ports, X55.10);
 *   3. the ports table's country sets ("MOROCCO" → every MA port);
 *   4. coastal proximity: any open code within PROXIMITY_NM of a load code
 *      (CASABLANCA → Jorf Lasfar is ~50 nm — same coast, not the same port).
 *
 * A null or unresolvable position FAILS the gate with the reason named —
 * "no position" never silently passes again.
 */

import { matchPortCode } from "./candidates";
import { matchRange, rangeMembershipOf } from "./ranges";
import { artifactBaselineByCode } from "./artifact-port-baseline";
import { gazetteerCached, type GazetteerIndex } from "./gazetteer";
import { greatCircleNm } from "@/lib/engine/routing/geodesy";

/** Two hulls' open ports this close to the load side are the same coast. */
export const AREA_PROXIMITY_NM = 250;

/** date/ETA filler words stripped before resolution ("ETA Fazendinha BRAZIL") */
const FILLER = /\b(eta|etd|open|opening|openning|prompt|early|mid|late|end|beginning|first|half|second|spot|fyi|pls|please|berth|anchorage|roads?|port|of|the|approx|about|around)\b/gi;

/** The ports table's country column is ISO-2 — position text arrives as
 *  NAMES ("MOROCCO"), so the country step maps name → ISO → that country's
 *  port codes. The desk's trading world; a missing name is simply not a
 *  country match (never a guessed one). */
export const COUNTRY_ISO: Record<string, string> = {
  morocco: "MA", algeria: "DZ", tunisia: "TN", libya: "LY", egypt: "EG",
  mauritania: "MR", senegal: "SN", gambia: "GM", guinea: "GN", "sierra leone": "SL", liberia: "LR",
  "ivory coast": "CI", "cote d'ivoire": "CI", ghana: "GH", togo: "TG", benin: "BJ", nigeria: "NG",
  cameroon: "CM", gabon: "GA", congo: "CG", angola: "AO", namibia: "NA", "south africa": "ZA",
  mozambique: "MZ", tanzania: "TZ", kenya: "KE", djibouti: "DJ", somalia: "SO", eritrea: "ER", sudan: "SD",
  "saudi arabia": "SA", saudi: "SA", yemen: "YE", oman: "OM", uae: "AE", "united arab emirates": "AE",
  qatar: "QA", bahrain: "BH", kuwait: "KW", iraq: "IQ", iran: "IR", jordan: "JO", israel: "IL",
  lebanon: "LB", syria: "SY", turkey: "TR", turkiye: "TR", cyprus: "CY", greece: "GR",
  albania: "AL", montenegro: "ME", croatia: "HR", italy: "IT", malta: "MT", spain: "ES",
  portugal: "PT", france: "FR", belgium: "BE", netherlands: "NL", holland: "NL", germany: "DE",
  denmark: "DK", poland: "PL", sweden: "SE", norway: "NO", finland: "FI",
  estonia: "EE", latvia: "LV", lithuania: "LT", russia: "RU", ukraine: "UA", georgia: "GE",
  romania: "RO", bulgaria: "BG", uk: "GB", britain: "GB", "united kingdom": "GB", ireland: "IE",
  india: "IN", pakistan: "PK", bangladesh: "BD", "sri lanka": "LK", myanmar: "MM", thailand: "TH",
  vietnam: "VN", malaysia: "MY", singapore: "SG", indonesia: "ID", philippines: "PH",
  china: "CN", taiwan: "TW", "south korea": "KR", korea: "KR", japan: "JP",
  australia: "AU", "new zealand": "NZ",
  usa: "US", "united states": "US", "us gulf": "US", america: "US", canada: "CA", mexico: "MX",
  colombia: "CO", venezuela: "VE", guyana: "GY", suriname: "SR", brazil: "BR",
  argentina: "AR", uruguay: "UY", chile: "CL", peru: "PE", ecuador: "EC", panama: "PA",
  "dominican republic": "DO", jamaica: "JM", "trinidad and tobago": "TT", "trinidad": "TT",
};

export interface GeoTarget {
  codes: Set<string>;
  /** how the text resolved — carried into the reason lines */
  via: "port" | "range" | "country";
  label: string;
}

/** X55.10: coordinates are the gazetteer's — the warm index first (the async
 *  callers warm it via loadGazetteer), the demoted artifact baseline as the
 *  alias fallback for artifact-era codes. Never the live routing artifact. */
function coordsOf(code: string): { lat: number; lon: number } | null {
  const row = gazetteerCached()?.byCode.get(code);
  if (row && row.lat != null && row.lon != null) return { lat: row.lat, lon: row.lon };
  const baked = artifactBaselineByCode(code);
  return baked ? { lat: baked.lat, lon: baked.lon } : null;
}

/**
 * Free position text → a code set. `countryPorts` maps lowercase country →
 *  port codes (the caller builds it once from the ports table). Returns null
 * when nothing resolves — the caller decides what an unresolvable means.
 * X55.10: the range rung's member set is the gazetteer's — `gaz` is the warm
 * gazetteer index (loadGazetteer); without it a range falls through, never
 * to the demoted artifact.
 */
export function geoTargetOf(text: string | null | undefined, countryPorts: Map<string, string[]>, gaz?: GazetteerIndex | null): GeoTarget | null {
  const cleaned = (text ?? "").replace(FILLER, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  // 1. a port
  const code = matchPortCode(cleaned);
  if (code) return { codes: new Set([code]), via: "port", label: cleaned };
  // 2. the range grammar — gazetteer membership, stored artifact-era codes
  //    matched through the alias keys (matchCodes)
  const range = matchRange(cleaned.toLowerCase());
  if (range && gaz) {
    const m = rangeMembershipOf(range, gaz);
    if (m.matchCodes.length) return { codes: new Set(m.matchCodes), via: "range", label: cleaned };
  }
  // 3. a country (name → ISO-2 → the ports table's country column)
  const lower = cleaned.toLowerCase();
  const names = Object.keys(COUNTRY_ISO).sort((a, b) => b.length - a.length);
  for (const n of names) {
    if (lower === n || new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower)) {
      const iso = COUNTRY_ISO[n];
      // the table keys ISO codes as stored (uppercase); try both cases
      const codes = countryPorts.get(iso.toLowerCase()) ?? countryPorts.get(iso) ?? [];
      if (codes.length) return { codes: new Set(codes), via: "country", label: cleaned };
    }
  }
  // the text itself may BE an ISO code ("MA", "ua")
  const asIso = countryPorts.get(lower) ?? countryPorts.get(lower.toUpperCase()) ?? [];
  if (asIso.length) return { codes: new Set(asIso), via: "country", label: cleaned };
  return null;
}

export interface AreaVerdict {
  match: boolean;
  basis: string;
}

/** The gate: load side vs an open position, geographically. */
export function areaMatch(load: GeoTarget | null, open: GeoTarget | null): AreaVerdict {
  if (!open) return { match: false, basis: "no position — area unverifiable, excluded (X42.21c)" };
  if (!load) return { match: true, basis: `no load-side target — area not gated (position: ${open.label} via ${open.via})` };
  for (const c of open.codes) {
    if (load.codes.has(c)) return { match: true, basis: `${c} ∈ load side (${load.label} via ${load.via})` };
  }
  // coastal proximity — not the same port, maybe the same coast
  let best: { nm: number; open: string; load: string } | null = null;
  for (const oc of open.codes) {
    const oco = coordsOf(oc);
    if (!oco) continue;
    for (const lc of load.codes) {
      const lco = coordsOf(lc);
      if (!lco) continue;
      const nm = greatCircleNm([oco.lat, oco.lon], [lco.lat, lco.lon]);
      if (best == null || nm < best.nm) best = { nm, open: oc, load: lc };
    }
  }
  if (best && best.nm <= AREA_PROXIMITY_NM) {
    return { match: true, basis: `${best.open} is ${Math.round(best.nm)} nm from ${best.load} (≤ ${AREA_PROXIMITY_NM} nm coastal rule)` };
  }
  return {
    match: false,
    basis: best
      ? `nearest is ${best.open}→${best.load} at ${Math.round(best.nm)} nm — beyond the ${AREA_PROXIMITY_NM} nm coastal rule (${open.label} via ${open.via} vs ${load.label})`
      : `${open.label} (${open.via}) shares no port with ${load.label} (${load.via})`,
  };
}

/**
 * The country map, read ONCE per process-minute.
 *
 * Two defects this replaces. (1) The gazetteer is 17,525 rows since X42.27b,
 * but callers read it with `.limit(2000)` — the country gate silently saw an
 * eighth of the world, and "MOROCCO" resolving to nothing looks identical to
 * "MOROCCO has no ports". (2) Re-reading all 17.5k rows per lane run is the
 * same per-call round trip that saturated the pool on 2026-08-07; the ports
 * table changes at gazetteer-seed pace, not at run pace.
 */
const PORTS_TTL_MS = 60_000;
const PORTS_PAGE = 1000;
let portsCache: { at: number; map: Map<string, string[]>; rows: number } | null = null;

/** Test seam. */
export function __resetCountryPortsCache() {
  portsCache = null;
}

/** The narrow slice of the client this needs — no `any`, and a fake in a
 *  test only has to implement these four calls. */
interface PortsReader {
  from(table: string): {
    select(cols: string): {
      order(col: string, opts: { ascending: boolean }): {
        range(from: number, to: number): PromiseLike<{ data: unknown; error: { message: string } | null }>;
      };
    };
  };
}

export async function loadCountryPorts(
  db: PortsReader,
): Promise<{ map: Map<string, string[]>; rows: number }> {
  const now = Date.now();
  if (portsCache && now - portsCache.at < PORTS_TTL_MS) return { map: portsCache.map, rows: portsCache.rows };
  // paged to the FULL table — PostgREST caps a request at its own ceiling, so
  // a single big `limit` is a truncation waiting to happen
  const all: { unlocode: string; country: string | null }[] = [];
  // MAX_PAGES is a runaway guard, not a horizon: the gazetteer is ~17.5k rows
  // and this allows 200k. A backend that ignored `range` would otherwise
  // return a full page forever and spin here.
  const MAX_PAGES = 200;
  let page_i = 0;
  for (let from = 0; page_i < MAX_PAGES; from += PORTS_PAGE, page_i++) {
    const { data, error } = await db
      .from("ports").select("unlocode, country")
      .order("unlocode", { ascending: true })
      .range(from, from + PORTS_PAGE - 1);
    if (error) throw new Error(`country ports read: ${error.message}`);
    const page = (data ?? []) as { unlocode: string; country: string | null }[];
    all.push(...page);
    if (page.length < PORTS_PAGE) break;
  }
  if (page_i >= MAX_PAGES) {
    throw new Error(`country ports read did not terminate after ${MAX_PAGES} pages — refusing a partial gazetteer rather than gating geography on an eighth of the world`);
  }
  const map = countryPortMap(all);
  portsCache = { at: now, map, rows: all.length };
  return { map, rows: all.length };
}

/** ports table → country map (lowercase country → port codes). */
export function countryPortMap(rows: { unlocode: string; country: string | null }[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const c = (r.country ?? "").trim().toLowerCase();
    if (!c) continue;
    (out.get(c) ?? out.set(c, []).get(c)!).push(r.unlocode);
  }
  return out;
}
