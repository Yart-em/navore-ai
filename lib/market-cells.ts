/**
 * Market-cell LANE resolution (SOW App A #3) — pure and deterministic, no LLM.
 *
 * TERMINOLOGY: a "route" on a market cell is a TRADE LANE — load basin →
 * discharge basin (USG → Continent) — NOT a sea path. Nothing here calls or
 * concerns the navore-routing engine.
 *
 * Facts arrive with free-text port fields ("Santos", "up river", "USG",
 * "CJK"…). Resolution is an exact-match dictionary after normalization:
 * no fuzzy matching, no guessing — an unmapped text resolves to null and the
 * resolver falls back to the class-only cell WITH a loud warning, so coverage
 * gaps surface in stats instead of silently degrading the index grain.
 */

const norm = (s: string): string =>
  // NFD-fold diacritics (Constanța→constanta): messages carry the local
  // spelling, this dictionary the ASCII one — same contract as matching/candidates
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Region shorthand brokers actually write, plus the major ports per basin. */
const REGION_ALIASES: Record<string, string[]> = {
  ECSA: [
    "ecsa", "east coast south america", "santos", "paranagua", "rio grande",
    "sao francisco do sul", "itaqui", "vitoria", "imbituba", "recalada",
    "up river", "upriver", "bahia blanca", "necochea", "quequen", "san lorenzo",
    "rosario", "buenos aires", "montevideo", "nueva palmira",
  ],
  USG: [
    "usg", "us gulf", "usgulf", "houston", "new orleans", "nola", "corpus christi",
    "mobile", "galveston", "lake charles", "brownsville", "burnside",
    "myrtle grove", "destrehan", "convent", "mississippi river", "south west pass",
  ],
  USEC: ["usec", "us east coast", "norfolk", "baltimore", "savannah", "charleston", "philadelphia", "hampton roads"],
  NCSA: ["ncsa", "caribs", "caribbean", "puerto bolivar", "santa marta", "rio haina", "kingston", "maracaibo", "cartagena"],
  Continent: [
    "continent", "ara", "ara range", "rotterdam", "antwerp", "amsterdam",
    "hamburg", "bremen", "ghent", "dunkirk", "immingham", "hull", "terneuzen",
    "flushing", "vlissingen", "rouen", "la pallice",
  ],
  Baltic: [
    "baltic", "ventspils", "riga", "klaipeda", "gdansk", "gdynia", "szczecin",
    "ust luga", "st petersburg", "saint petersburg", "liepaja", "skaw",
  ],
  Med: [
    "med", "mediterranean", "east med", "west med", "gibraltar", "ravenna",
    "venice", "koper", "trieste", "marseille", "fos", "valencia", "tarragona",
    "casablanca", "alexandria", "damietta", "iskenderun", "mersin", "izmir",
    "canakkale", "piraeus", "volos", "thessaloniki", "malta", "augusta",
    "civitavecchia", "naples", "livorno", "sfax", "tunis", "algiers", "oran", "annaba",
  ],
  "Black Sea": [
    "black sea", "bsea", "odesa", "odessa", "chornomorsk", "pivdennyi", "yuzhny",
    "mykolaiv", "nikolaev", "constanta", "varna", "burgas", "novorossiysk",
    "tuapse", "poti", "batumi", "samsun", "trabzon", "izmail", "reni", "giurgiulesti",
  ],
  "West Africa": ["wafr", "west africa", "lagos", "apapa", "tema", "abidjan", "dakar", "conakry", "freetown", "douala", "lome", "cotonou", "takoradi"],
  "South Africa": ["safr", "south africa", "richards bay", "durban", "saldanha", "port elizabeth", "cape town", "maputo", "beira"],
  MEG: [
    "meg", "pg", "ag", "arabian gulf", "persian gulf", "jebel ali", "dammam",
    "jubail", "kuwait", "shuaiba", "bahrain", "sohar", "salalah", "fujairah",
    "bandar abbas", "umm qasr", "basra",
  ],
  WCI: ["wci", "west coast india", "kandla", "mundra", "sikka", "hazira", "jnpt", "nhava sheva", "mumbai", "goa", "mormugao", "new mangalore", "cochin"],
  ECI: [
    "eci", "east coast india", "chennai", "ennore", "krishnapatnam", "kakinada",
    "visakhapatnam", "vizag", "paradip", "haldia", "kolkata", "gangavaram",
    "dhamra", "tuticorin", "chittagong", "chattogram", "mongla",
  ],
  "SE Asia": [
    "seasia", "se asia", "southeast asia", "singapore", "port klang", "penang",
    "pasir gudang", "jakarta", "surabaya", "cigading", "samarinda",
    "banjarmasin", "taboneo", "balikpapan", "ho chi minh", "phu my", "cai lan",
    "haiphong", "bangkok", "koh sichang", "manila", "cebu", "davao",
  ],
  "Far East": [
    "feast", "far east", "fareast", "china", "cjk", "qingdao", "shanghai",
    "ningbo", "tianjin", "xingang", "dalian", "bayuquan", "caofeidian",
    "jingtang", "rizhao", "lianyungang", "fangcheng", "zhanjiang", "guangzhou",
    "huangpu", "hong kong", "kaohsiung", "taichung", "japan", "tokyo",
    "yokohama", "chiba", "kashima", "nagoya", "osaka", "kobe", "mizushima",
    "fukuyama", "korea", "south korea", "busan", "pohang", "gwangyang",
    "incheon", "ulsan", "singapore japan range",
  ],
  Australia: [
    "australia", "newcastle", "port kembla", "gladstone", "hay point",
    "abbot point", "dampier", "geraldton", "kwinana", "esperance", "adelaide",
    "geelong", "portland", "brisbane", "mackay", "bunbury", "albany",
  ],
  NoPac: ["nopac", "vancouver", "seattle", "longview", "kalama", "tacoma", "prince rupert"],
};

const ALIAS_TO_REGION: Map<string, string> = (() => {
  const m = new Map<string, string>();
  for (const [region, aliases] of Object.entries(REGION_ALIASES)) {
    for (const a of aliases) {
      const key = norm(a);
      // A duplicate alias across regions would resolve nondeterministically by
      // object order — refuse to build rather than guess.
      const prev = m.get(key);
      if (prev && prev !== region) throw new Error(`market-cells: alias "${a}" maps to both ${prev} and ${region}`);
      m.set(key, region);
    }
  }
  return m;
})();

/** Free-text port/region → basin name, or null (never a guess). */
export function resolveRegion(portText: string | null | undefined): string | null {
  if (!portText || typeof portText !== "string") return null;
  let t = norm(portText);
  if (!t) return null;
  t = t.replace(/^port of /, "");
  const direct = ALIAS_TO_REGION.get(t);
  if (direct) return direct;
  // "santos brazil", "1sp santos" — try dropping one leading/trailing token.
  // If BOTH ends resolve but to DIFFERENT regions ("santos rotterdam"), the
  // input is ambiguous and the honest answer is null, not an order-dependent
  // guess — the module's contract is "exact match, never a guess". Only a
  // single unambiguous hit (or two that agree) resolves.
  const tokens = t.split(" ");
  if (tokens.length > 1) {
    const dropLast = ALIAS_TO_REGION.get(tokens.slice(0, -1).join(" ")) ?? null;
    const dropFirst = ALIAS_TO_REGION.get(tokens.slice(1).join(" ")) ?? null;
    if (dropLast && dropFirst) return dropLast === dropFirst ? dropLast : null;
    return dropLast ?? dropFirst;
  }
  return null;
}

/**
 * Vessel class from a stated DWT — used when the vessel is unresolved (no IMO)
 * but the message states tonnage ("abt 56k dwt"). Same buckets as the
 * anonymizer's grain; deliberately NOT covering handysize (out of beachhead).
 */
export function dwtToClass(dwt: number | null | undefined): string | null {
  if (typeof dwt !== "number" || !isFinite(dwt)) return null;
  if (dwt >= 50_000 && dwt < 60_000) return "supramax";
  if (dwt >= 60_000 && dwt < 68_000) return "ultramax";
  if (dwt >= 68_000 && dwt <= 85_000) return "panamax";
  return null;
}

export const laneKey = (vesselClass: string, load: string, disch: string): string =>
  `${vesselClass}|${load}|${disch}`;

export interface CellMaps {
  /** laneKey(class, loadRegion, dischRegion) → market_cell_id */
  byLane: Map<string, number>;
  /** vessel_class → class-only market_cell_id (route_id null, 0006 seed) */
  byClass: Map<string, number>;
}

export interface CellResolution {
  cellId: number;
  grain: "lane" | "class";
}

/**
 * Most specific cell available: lane cell when class + both basins resolve and
 * the lane is seeded; class cell otherwise; null when even the class is
 * unknown. Pure — the caller owns DB reads/writes and warning aggregation.
 */
export function resolveCell(
  maps: CellMaps,
  vesselClass: string | null,
  loadPort: string | null | undefined,
  dischPort: string | null | undefined,
): CellResolution | null {
  if (!vesselClass) return null;
  const load = resolveRegion(loadPort);
  const disch = resolveRegion(dischPort);
  if (load && disch) {
    const laneCell = maps.byLane.get(laneKey(vesselClass, load, disch));
    if (laneCell != null) return { cellId: laneCell, grain: "lane" };
  }
  const classCell = maps.byClass.get(vesselClass);
  return classCell != null ? { cellId: classCell, grain: "class" } : null;
}
