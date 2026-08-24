/**
 * X40 — the tonnage lane's tunables. The doctrine (lib/ops/thresholds.ts):
 * every number has a reason, and the reason is written next to it. These are
 * seeded defaults — X40.10 says calibration comes from the desk's own fixture
 * history as the graph accumulates it; until then every one is QUOTABLE (the
 * lane echoes the config it ran with on every list).
 *
 * Nothing here is buried: the /ops pipeline tab renders this block verbatim.
 */

/** X40.1 — voyage constants (bunkers + fresh water + constants ON TOP of the
 *  cargo quantity). Short regional voyage ≈ 1,300 mt; ocean ≈ 1,680 mt. This
 *  is why 61,000 mt needs 63,000 dwt, not 61,000. */
export const CONSTANTS_REGIONAL_MT = 1300;
export const CONSTANTS_OCEAN_MT = 1680;
/** The regional/ocean split on the LADEN leg. Black Sea → Continent is
 *  regional (~1.5–2.5k nm); beyond this the voyage is ocean for constants
 *  purposes. A desk constant, not a physical law — surfaced, calibratable. */
export const OCEAN_VOYAGE_NM = 3000;
/** X40.1 (rev. 2026-08-04) — the cap depends on the quantity regime:
 *  min/max (fixed quantity): full intake within ~110% of the stem (every
 *  tonne of spare deadweight is hauled unpaid; a 43k ship on a 33k min/max
 *  dies on the owner's maths). MOLOO: the tolerance sizes the ship WITHIN
 *  the range, so the cap anchors to the TOP: ≤ ~111% of max-declarable. */
export const FIXED_CAP_MULT = 1.10;
export const MOLOO_CAP_MULT = 1.11;
/** X46.1(c) — the PART-LOADER admission ceiling on a capped stem: an over-band
 *  hull up to max-declarable × this can still take the stem as a PART cargo,
 *  so she is KEPT as the EDGE cohort behind the widen-ask (X44.12a), never
 *  dropped by the cap. The same 1.6 boundary the cargo spec's impliedClasses
 *  calls "absurdly large for a capped stem" — one doctrine, two call sites. */
export const PART_LOADER_CAP_MULT = 1.6;
/** Grain-space per dwt for a typical handy (cft) — the effective-intake
 *  cubic edge. Light cargoes cube out at ~93% of dwt against sf 46–48 cft.
 *  X42.33(m)(ii): superseded at the band by the per-class ratios below —
 *  kept for the lane's cubic_risk strip until that reads the class ratio. */
export const GRAIN_CUBIC_CFT_PER_DWT = 44.5;
/** X42.33(m)(ii) — class-typical grain m³ per dwt, the cubic back-calc's
 *  divisor: required_dwt_cubic = min_declarable × SF_m3mt ÷ class ratio.
 *  The band uses the order's vessel_class when stated, else the supramax
 *  default (the desk's modal class), and the notes NAME which ratio ran. */
export const CLASS_STOWAGE_RATIO_M3_PER_DWT: Record<string, number> = {
  handysize: 1.30,
  supramax: 1.24,
  ultramax: 1.22,
  kamsarmax: 1.19,
  panamax: 1.19,
};
export const CLASS_STOWAGE_RATIO_DEFAULT = 1.24; // supramax — named at use
export function classStowageRatio(vesselClass: string | null | undefined): { ratio: number; named: string } {
  const k = (vesselClass ?? "").trim().toLowerCase();
  for (const [cls, ratio] of Object.entries(CLASS_STOWAGE_RATIO_M3_PER_DWT)) {
    if (k === cls || (k.length > 2 && k.includes(cls))) return { ratio, named: cls };
  }
  return { ratio: CLASS_STOWAGE_RATIO_DEFAULT, named: "supramax (default — no class on the order)" };
}
/** The marginal strip: effective intake within this share of the stem gets
 *  the cubic_risk flag — per-hull grain cubic is in no vendor feed, and the
 *  outreach asks the owner to confirm (the ask is the resolver). */
export const CUBIC_RISK_BAND = 0.05;
/** X40.1 — the stowage regime boundary (m³/mt). Bauxite (0.63–0.70) and
 *  clinker (~0.55) never cube out in a bulker: intake is pure deadweight.
 *  Grain (~1.2) cubes. Above this SF the volume binds and hold cubic is an
 *  explicit unknown the lane must name, never assume. */
export const SF_DEADWEIGHT_MAX_M3MT = 0.75;

/** X40.5b.3 — the dwt FLOOR for a geared stem: stem × ~1.015 (constants +
 *  minimal bunkers on a short ballast), NOT stem + 1,700. The flat additive
 *  floor excluded CS FORTUNE — the one ship with ~0% deadfreight, the best
 *  ship by the desk's own 10% rule. Ungeared stems keep the X40.1 constants. */
export const GEARED_FLOOR_MULT = 1.015;

/** X40.6b.2 — gate 2 (economics): the repositioning cost from open position
 *  to load port must clear this share of gross freight. MACAW failed at 44%;
 *  nothing failing gate 2 is approached, however comfortably it passes gate 1. */
export const REPOSITION_CAP_PCT = 0.25;

/** X40.5b.2 — canal/strait/bunker-hub destinations are TRANSIT MARKS, never
 *  voyage ends: looked through, never dropped as "discharge unresolved".
 *
 *  "trist" was REMOVED 2026-08-12 (X46.3): TRIST is the gazetteer's UN/LOCODE
 *  for TRIESTE — a real voyage end, not a transit mark. The entry was a guess
 *  at "TR IST" (Istanbul shorthand); Istanbul stays under its own name, and a
 *  bunkering/transit call the dictionary does not know is now the X46.3 model
 *  classification's job, never a baked guess that eats a genuine port.
 *
 *  "skaw"/"skagen" ADDED 2026-08-13 (golden-QA loop 2, run 15cb7eaf): the
 *  Skaw — Skagen, DK, the Baltic↔North Sea cape — is X47.D.33(c)'s own
 *  example transit mark, but the set never carried it: BAM TRITON broadcast
 *  destination "SKAW" and unresolved as discharge_port_unresolved instead of
 *  reading the look-through. Entries stay lowercase (matched on lowercased
 *  destination text).
 *
 *  golden-QA loop 4 (2026-08-14, run cd6147f1): the set becomes a MAP — every
 *  mark now carries the transit's COORDINATES. A bare name could look a hull
 *  THROUGH the mark but never route her: "waypoint destination skaw carries
 *  no routable port and her re-entrancy is unconfirmed" quarantined the whole
 *  BAM TRITON class while her re-entrant open position was computable. With
 *  coordinates the look-through routes fix→mark (the lane times her ETA) and
 *  the funnel prices mark→load by coordinate-snap. Membership reads
 *  (`.has(...)`) are unchanged for every consumer. */
export const WAYPOINT_PORTS: ReadonlyMap<string, { lat: number; lon: number }> = new Map([
  ["suez", { lat: 30.50, lon: 32.35 }],
  ["suez canal", { lat: 30.50, lon: 32.35 }],
  ["gosuez", { lat: 30.50, lon: 32.35 }],
  ["egsuz", { lat: 30.50, lon: 32.35 }],
  ["gibraltar", { lat: 35.95, lon: -5.75 }],
  ["gigib", { lat: 35.95, lon: -5.75 }],
  ["las palmas", { lat: 28.15, lon: -15.41 }],
  ["eslpa", { lat: 28.15, lon: -15.41 }],
  ["singapore", { lat: 1.25, lon: 103.85 }],
  ["sgsin", { lat: 1.25, lon: 103.85 }],
  ["istanbul", { lat: 41.12, lon: 29.08 }],
  ["bosphorus", { lat: 41.12, lon: 29.08 }],
  ["canakkale", { lat: 40.02, lon: 26.40 }],
  ["dardanelles", { lat: 40.02, lon: 26.40 }],
  ["skaw", { lat: 57.72, lon: 10.59 }],
  ["skagen", { lat: 57.72, lon: 10.59 }],
]);

/** golden-QA loop 4: the mark's coordinates for a lowercased destination
 *  text — exact membership first, then the same contains-match the
 *  look-through's `isWaypoint` uses. Null = not a transit mark. */
export function waypointCoordsFor(text: string): { lat: number; lon: number } | null {
  const t = text.trim().toLowerCase();
  const exact = WAYPOINT_PORTS.get(t);
  if (exact) return exact;
  for (const [mark, coords] of WAYPOINT_PORTS) {
    if (t.includes(mark)) return coords;
  }
  return null;
}

/** Basin re-entrants (X40.5b.4): a ship heading BACK toward the load basin —
 *  coming home empty or freeing, her timing self-aligns, her owner hunts the
 *  re-entry cargo (low P(gone); ballast priced as DEVIATION from her track).
 *  Course sectors (degrees): N 315–45, E 45–135, S 135–225. */
export const RE_ENTRANT_HEADINGS: Record<string, { toward: string[]; courses: [number, number][] }> = {
  suez: { toward: ["med", "bsea"], courses: [[315, 45]] },          // northbound
  "suez canal": { toward: ["med", "bsea"], courses: [[315, 45]] },
  gibraltar: { toward: ["med", "bsea"], courses: [[45, 135]] },     // eastbound
  bosphorus: { toward: ["bsea"], courses: [[135, 225]] },           // southbound
  istanbul: { toward: ["bsea"], courses: [[135, 225]] },
  canakkale: { toward: ["bsea"], courses: [[135, 225]] },
  dardanelles: { toward: ["bsea"], courses: [[135, 225]] },
};

/**
 * X55.10 — the re-entrant check's basin vocabulary, answered from COORDS.
 * The artifact's PortSnap.basin answered graph components ("ocean"/"caspian")
 * — a vocabulary the `toward` lists above never matched, so the production
 * check was inert while the artifact owned identity. The gazetteer owns the
 * port's coordinates now (lane-run warms the index); these boxes classify
 * them in the check's own vocabulary. Deliberately coarse (the ranges.ts
 * doctrine: boxes classify, they are not a geography engine); "bsea" first —
 * its box clips the N Marmara corner of the Med box.
 */
export const RE_ENTRANT_BASIN_BOXES: Record<string, { latMin: number; latMax: number; lonMin: number; lonMax: number }[]> = {
  bsea: [{ latMin: 40.9, latMax: 47.4, lonMin: 27.3, lonMax: 41.8 }], // the ranges.ts black_sea box
  med: [{ latMin: 30.2, latMax: 45.9, lonMin: -6, lonMax: 37.5 }],    // the whole Mediterranean basin
};

/** lat/lon → the re-entrant basin key ("bsea"/"med"), or null off both. */
export function reEntrantBasinAt(lat: number, lon: number): string | null {
  for (const [key, boxes] of Object.entries(RE_ENTRANT_BASIN_BOXES)) {
    if (boxes.some((b) => lat >= b.latMin && lat <= b.latMax && lon >= b.lonMin && lon <= b.lonMax)) return key;
  }
  return null;
}

/** A course in a sector, wrap-safe (the 315–45 sector crosses north). */
export function courseInSector(course: number, [lo, hi]: [number, number]): boolean {
  const c = ((course % 360) + 360) % 360;
  return lo <= hi ? c >= lo && c <= hi : c >= lo || c <= hi;
}

/* ───────────────── X40.5c — behavioural gates for high-risk areas ───────────────── */

/** Port mentions are TOKEN matches, never substring: "SERENITY" is not
 *  "reni", "TAMANDARE" is not "taman", "DAMADEN MARU" is not "aden". A
 *  multi-word port ("st petersburg", "st petersburg") matches as a
 *  consecutive token sequence; an exact UN/LOCODE matches exactly. This is
 *  the X39.6 doctrine applied to places: fuzzy strings are never evidence. */
export function textMentionsPort(text: string, port: string): boolean {
  const tokens = text.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  const needle = port.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter(Boolean);
  if (needle.length === 0) return false;
  if (needle.length === 1) {
    return tokens.includes(needle[0]) || tokens.includes(needle[0].replace(/-/g, "")) ;
  }
  outer: for (let i = 0; i + needle.length <= tokens.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (tokens[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

/** A high-risk call is an OWNER's decision, not a ship's property — insurance,
 *  crew matrix, charterer base are set once, as risk policy. So candidacy for
 *  a risk-touching order is qualified by OBSERVED track (AIS), never by asking.
 *  Areas: port-call sets (presence at port-stay speed) and transit corridors
 *  (any position inside the bbox). order_codes are exact UN/LOCODEs; order_ports
 *  are token-matched name fragments. */
export interface RiskArea {
  key: string;
  type: "call" | "transit";
  /** the order-side trigger: ports that make an order "touch" this area */
  order_ports: string[];
  /** exact UN/LOCODEs for the code-normalized form of the same ports */
  order_codes?: string[];
  /** disqualifying context tokens (checked first): "lebanon" kills the
   *  tripoli-libya read of "tripoli lebanon" without losing a bare "Tripoli" */
  order_excludes?: string[];
  /** corridor bbox [latMin, latMax, lonMin, lonMax] (transit areas) */
  bbox?: [number, number, number, number];
  /** call-area port boxes for the track scan (name → bbox), coarse on purpose */
  port_boxes?: Record<string, [number, number, number, number]>;
  /** X44.11 layer 1 — GEOMETRIC matching, tokens demoted to a hint:
   *  ISO2 countries matched against the UN/LOCODE prefix of an order port
   *  ("SYLTK" → SY → syria fires with no token list to maintain) */
  countries?: string[];
  /** willingness vs compliance (X44.11 kind split): war/piracy inherit
   *  through the current controller; sanctions NEVER inherit and screen at
   *  the subs stage */
  kinds?: ("war" | "piracy" | "sanctions")[];
  /** gate = behavioral qualification; flag_premium = traded corridor, the
   *  premium named on the row, never a kill (ua-danube); flag_sanctions =
   *  subs-stage screen note only */
  gate_mode?: "gate" | "flag_premium" | "flag_sanctions";
  /** proposed rows (seat nominations) gate with their output LABELLED */
  status?: "confirmed" | "proposed";
}

// The const is the FALLBACK ONLY (X44.11): the risk_areas TABLE is the
// authority — loadRiskAreas(db) reads it, the seat proposes into it, the desk
// confirms rows once and every future order matches from layer 1. Keep this
// mirror in sync with the seed migration so a DB outage degrades to yesterday's
// doctrine, never to zero gates.
export const RISK_AREAS: Record<string, RiskArea> = {
  russia: {
    key: "russia",
    type: "call",
    countries: ["RU"],
    kinds: ["war"],
    gate_mode: "gate",
    order_ports: ["tuapse", "novorossiysk", "novorossiisk", "st petersburg", "ust-luga", "vysotsk", "vladivostok", "taman", "kavkaz"],
    order_codes: ["RUTUA", "RUNVS", "RULED", "RUULU"],
    port_boxes: {
      tuapse: [43.9, 44.3, 39.0, 39.3],
      novorossiysk: [44.5, 44.9, 37.6, 38.0],
      "ust-luga": [59.5, 59.9, 28.1, 28.5],
      "st petersburg": [59.7, 60.1, 29.9, 30.5],
      taman: [45.1, 45.4, 36.6, 36.9],
    },
  },
  goa: {
    key: "goa",
    type: "transit",
    kinds: ["piracy"],
    gate_mode: "gate",
    // GoA fires via the itinerary crossing (red_sea / gulf_of_aden / bab_el_mandeb
    // zone flags) AND via a call INSIDE the corridor: Saleef and Hodeidah sit
    // within it — a Yemen order needs both legs proven (X40.5c)
    order_ports: ["saleef", "hodeidah", "djibouti"],
    order_codes: ["YESLF", "YEHOD", "DJJIB"],
    bbox: [11.0, 15.5, 41.5, 52.5], // Gulf of Aden / southern Red Sea corridor
  },
  ukraine: {
    key: "ukraine",
    type: "call",
    countries: ["UA"],
    kinds: ["war"],
    // X44.11 data ruling: ua-danube is a TRADED corridor — the war-risk
    // premium is named on the row, the gate never kills (the desk's whole
    // book loads there)
    gate_mode: "flag_premium",
    order_ports: ["odessa", "odesa", "chornomorsk", "yuzhny", "pivdennyi", "reni", "izmail", "ust-dunaisk", "orlivka"],
    order_codes: ["UAODS", "UAILK", "UAIZM", "UAREN", "UAYUZ", "UAORL"],
    port_boxes: {
      odessa: [46.3, 46.7, 30.6, 30.9],
      chornomorsk: [46.2, 46.5, 30.6, 30.8],
      yuzhny: [46.4, 46.8, 30.9, 31.2],
      reni: [45.3, 45.5, 28.2, 28.5],
      izmail: [45.2, 45.5, 28.7, 29.0],
      orlivka: [45.2, 45.5, 29.5, 29.8],
    },
  },
  yemen: {
    key: "yemen",
    type: "call",
    countries: ["YE"],
    kinds: ["war", "piracy"],
    gate_mode: "gate",
    order_ports: ["saleef", "hodeidah", "aden", "mukalla"],
    order_codes: ["YESLF", "YEHOD", "YEADE"],
    port_boxes: {
      saleef: [15.2, 15.4, 42.6, 42.8],
      hodeidah: [14.7, 14.9, 42.9, 43.1],
      aden: [12.7, 12.9, 44.9, 45.1],
    },
  },
  libya: {
    key: "libya",
    type: "call",
    countries: ["LY"],
    kinds: ["war"],
    gate_mode: "gate",
    order_ports: ["tripoli", "benghazi", "misurata", "tobruk"],
    order_codes: ["LYTIP", "LYBEN", "LYMRA"],
    order_excludes: ["lebanon"], // the Lebanon Tripoli is a different port — killed explicitly, the bare name still fires
    port_boxes: {
      tripoli: [32.7, 33.0, 13.1, 13.4],
      benghazi: [32.0, 32.3, 20.0, 20.3],
      misurata: [32.2, 32.5, 15.0, 15.4],
    },
  },
  // X44.11 data-now rulings: the two rows the SOW names explicitly
  syria: {
    key: "syria",
    type: "call",
    countries: ["SY"],
    kinds: ["war", "sanctions"],
    gate_mode: "gate", // discharge legs GATE behaviorally; the sanctions half screens at subs
    order_ports: ["latakia", "lattakia", "tartus", "tartous", "banias"],
    order_codes: ["SYLTK", "SYTTS"],
    port_boxes: {
      latakia: [35.4, 35.6, 35.7, 35.9],
      tartus: [34.8, 35.0, 35.8, 36.0],
    },
  },
  venezuela: {
    key: "venezuela",
    type: "call",
    countries: ["VE"],
    kinds: ["sanctions"],
    // sanctions are COMPLIANCE: per-hull, per-entity, screened at the subs
    // stage, never behavioral, never inherited (X44.11 kind split)
    gate_mode: "flag_sanctions",
    order_ports: ["puerto cabello", "la guaira", "maracaibo", "jose terminal", "puerto la cruz"],
    order_codes: ["VEPBL", "VELAG", "VEMAR", "VEPLC"],
  },
};

/** The gate's evidence window (X40.5c.1: presence within 12 months). */
export const RISK_TRACK_MONTHS = 12;
/** Port-stay speed test: below this she is calling, not passing (kn). */
export const PORT_STAY_SPEED_KN = 1.5;
/** Inheritance: ownership continuity reads only a CURRENT controller record —
 *  a sale or manager change breaks the inheritance (the willingness left
 *  with the seller). A record older than this downgrades to unverified. */
export const CONTINUITY_DAYS = 365;

/* ───────────────── X40.5d — the trapped fleet ───────────────── */

/** Blockaded ports are graveyards, not destinations: vessels showing them
 *  have been STUCK since 2022. Candidacy AND destination resolution stop at
 *  these — a ship pointed at one has fossil AIS, a ship sitting in one is
 *  not tonnage. Extend as the war moves. NESTED boxes first (Nika Tera sits
 *  inside Mykolaiv's box) so the audit names the right port. */
export const BLOCKED_PORTS: Record<string, { aliases: string[]; bbox: [number, number, number, number] }> = {
  "nika tera": { aliases: ["nika tera", "nika-tera"], bbox: [46.9, 47.1, 31.9, 32.1] },
  mykolaiv: { aliases: ["mykolaiv", "mykolayiv", "nikolaev", "uamyk"], bbox: [46.7, 47.1, 31.8, 32.2] },
  kherson: { aliases: ["kherson", "uakhe"], bbox: [46.5, 46.8, 32.5, 32.8] },
};

/** The static-position quarantine: dwell beyond this at one spot =
 *  laid-up/trapped/under-arrest, quarantine regardless of any other signal. */
export const DWELL_QUARANTINE_D = 45;

/** X40.2 — vessel_find's stated page cap. A slice returning exactly this many
 *  rows is TRUNCATED, not complete, and the truncation is biased (fastest
 *  queries return first, which skews small). Re-slice finer, recurse, log. */
export const VENDOR_PAGE_CAP = 500;
/** The finest a dwt window may be sliced before residual truncation is
 *  admitted LOUDLY (never silently). */
export const MIN_DWT_WINDOW_MT = 1000;

/** X40.3 — trim reads from ABSOLUTE draught banded by size class, never a
 *  ratio against draught_max (103 of 213 ships reported current > "max" on
 *  3 Aug — the field is not the summer draft). Between the bands: claim
 *  nothing, the same doctrine as the coaster ratio rule. Outside the banded
 *  classes: claim nothing either. */
export const TRIM_BANDS = [
  // X42.23(a): the classes below 40k — the census evidence: 28 of 31 in-band
  // hulls quarantined in the gap between the ORDER's floor (38k) and the
  // CLASSIFIER's floor (40k). RICARDA 39,949 dwt died unresolvable by 51 t.
  // Values calibrated ≈ (X14.2 ballast ratio ≈0.65 of summer marks);
  // the calibration lane owns the refinements.
  { cls: "coaster", min_dwt: 3_000, max_dwt: 10_000, laden_ge_m: 7.0, ballast_le_m: 4.5 },
  { cls: "handysize", min_dwt: 10_000, max_dwt: 40_000, laden_ge_m: 9.8, ballast_le_m: 7.0 },
  { cls: "handy_supra_ultra", min_dwt: 40_000, max_dwt: 65_000, laden_ge_m: 11.5, ballast_le_m: 8.0 },
  { cls: "panamax_kamsarmax", min_dwt: 65_000, max_dwt: 85_000, laden_ge_m: 12.5, ballast_le_m: 8.5 },
] as const;

/** X40.4 — a laden ship's discharge allowance before she balls out to the
 *  next load port. 3 days is the desk norm for geared bulk tonnage on a
 *  regional discharge; calibratable per port once congestion feeds it. */
export const DISCHARGE_ALLOWANCE_D = 3;

/** X40.6 — the well's floor rules. slack = cancelling − free_at;
 *  require slack ≥ k × pending_operations. */
export const K_SLACK_PER_OP_D = 1;
/** τ_market: an open ship in an ACTIVE market fixes elsewhere in ~4 days.
 *  Longer in a dead one (index direction is the proxy). Ship-specific via
 *  the distress factor, never a market constant at read time. */
export const TAU_MARKET_D = 4;
/** Laycan opening within this many days is PROMPT (certainty dominates the
 *  well; OPEN outranks equal-cost pending-op ships). */
export const PROMPT_LAYCAN_D = 5;
/** Laycan opening beyond this is FORWARD: idle-now ships are flagged
 *  bridge_or_gone — their realistic path back is an intermediate fixture. */
export const FORWARD_LAYCAN_D = 7;
/** Forward lists name their re-sweep dates instead of presenting a stale
 *  snapshot as final: T−5 and T−2 before laycan opening. */
export const RESWEEP_OFFSETS_D = [5, 2] as const;

/** X40.10 — the motivation signals. Each is a dated claim on the
 *  company/vessel, quotable per ship (signal, source, date). */
export const DISTRESS_IDLE_PER_D_USD = 400; // stopped + ballast trim at/near a load area, per observed day
export const DISTRESS_IDLE_CAP_D = 7;
export const FOR_ORDERS_DISCOUNT_USD = 1000; // destination FOR ORDERS / blank — an advertisement of openness
export const AGE_FACTORS = [
  { from_year: 2015, factor: 1.0 },
  { from_year: 2005, factor: 0.9 },
  { from_year: 0, factor: 0.78 },
] as const;
/** Index direction scales the discounts: a falling index widens them (the
 *  owner's alternative is worse), a firming one shrinks them. */
export const INDEX_FALLING_DISCOUNT_MULT = 1.25;
export const INDEX_FIRMING_DISCOUNT_MULT = 0.75;
/** τ_ship = τ_market × distress_factor; the factor is the reservation's
 *  relative drop, floored so a bleeding ship still gets a nonzero τ. */
export const DISTRESS_FACTOR_FLOOR = 0.25;

/** X40.6/X40.10 — the money defaults, surfaced with every list. */
export const DESK_COMM_PCT = 0.05; // address commission + brokerage, the voyage-v2 fixture convention (2.5–3.75 + 1.25)
/** relist_cost: one round of re-working the order — small, but nonzero.
 *  miss_cost is DERIVED per order (gross freight × commission — the fixture
 *  we lose), never a constant. */
export const RELIST_COST_USD = 5000;
/** War-risk allowance when the insurance lane has no quote for the zone —
 *  a config line surfaced with the list, never silently embedded. */
export const WAR_RISK_ALLOWANCE_USD = 50_000;
/** Port costs fallback — the cargo-funnel's standing convention (DAs $50k
 *  flat) until port_context.da_estimate_usd covers both ends. */
export const PORT_COSTS_FALLBACK_USD = 50_000;
/** Load/discharge handling default (mt/day, fshex) — the fixture convention. */
export const HANDLING_RATE_MT_D = 10_000;
/** Bunker price fallback — voyage.ts's standing default; the hub feed is a
 *  procurement item (the repo's market-feeds header says so). */
export const BUNKER_PRICE_FALLBACK_USD = 620;

/** X40.6 floor rule 2 — "equal-cost" tolerance for the prompt tiebreak:
 *  within this $/day band of fixability, an OPEN ship outranks a pending-op
 *  one on a prompt cargo (certainty dominates). */
export const EQUAL_COST_BAND_USD_DAY = 500;

/** X40.7 — commodities whose discharge is typically grab-based at ports with
 *  little shore equipment. A HINT for the gear question only: gear is an
 *  explicit unknown to be asked of owners in the first message, never
 *  inferred from size class. */
export const GRAB_HINT_COMMODITIES = ["clinker", "cement", "scrap"] as const;

export interface X40Config {
  constants_regional_mt: number; constants_ocean_mt: number; ocean_voyage_nm: number;
  upper_cap_mult: number; sf_deadweight_max_m3mt: number;
  fixed_cap_mult: number; moloo_cap_mult: number; part_loader_cap_mult: number; grain_cubic_cft_per_dwt: number; cubic_risk_band: number;
  vendor_page_cap: number; min_dwt_window_mt: number;
  discharge_allowance_d: number; k_slack_per_op_d: number;
  tau_market_d: number; prompt_laycan_d: number; forward_laycan_d: number;
  resweep_offsets_d: readonly number[];
  distress_idle_per_d_usd: number; distress_idle_cap_d: number; for_orders_discount_usd: number;
  index_falling_discount_mult: number; index_firming_discount_mult: number; distress_factor_floor: number;
  desk_comm_pct: number; relist_cost_usd: number; war_risk_allowance_usd: number;
  port_costs_fallback_usd: number; handling_rate_mt_d: number; bunker_price_fallback_usd: number;
  equal_cost_band_usd_day: number;
  geared_floor_mult: number; reposition_cap_pct: number;
  risk_track_months: number; port_stay_speed_kn: number; continuity_days: number; dwell_quarantine_d: number;
}

export function x40Config(over: Partial<X40Config> = {}): X40Config {
  return {
    constants_regional_mt: CONSTANTS_REGIONAL_MT,
    constants_ocean_mt: CONSTANTS_OCEAN_MT,
    ocean_voyage_nm: OCEAN_VOYAGE_NM,
    upper_cap_mult: FIXED_CAP_MULT, // legacy alias — the fixed-quantity cap (superseded semantics: MOLOO anchors to the TOP)
    fixed_cap_mult: FIXED_CAP_MULT,
    moloo_cap_mult: MOLOO_CAP_MULT,
    part_loader_cap_mult: PART_LOADER_CAP_MULT,
    grain_cubic_cft_per_dwt: GRAIN_CUBIC_CFT_PER_DWT,
    cubic_risk_band: CUBIC_RISK_BAND,
    sf_deadweight_max_m3mt: SF_DEADWEIGHT_MAX_M3MT,
    vendor_page_cap: VENDOR_PAGE_CAP,
    min_dwt_window_mt: MIN_DWT_WINDOW_MT,
    discharge_allowance_d: DISCHARGE_ALLOWANCE_D,
    k_slack_per_op_d: K_SLACK_PER_OP_D,
    tau_market_d: TAU_MARKET_D,
    prompt_laycan_d: PROMPT_LAYCAN_D,
    forward_laycan_d: FORWARD_LAYCAN_D,
    resweep_offsets_d: RESWEEP_OFFSETS_D,
    distress_idle_per_d_usd: DISTRESS_IDLE_PER_D_USD,
    distress_idle_cap_d: DISTRESS_IDLE_CAP_D,
    for_orders_discount_usd: FOR_ORDERS_DISCOUNT_USD,
    index_falling_discount_mult: INDEX_FALLING_DISCOUNT_MULT,
    index_firming_discount_mult: INDEX_FIRMING_DISCOUNT_MULT,
    distress_factor_floor: DISTRESS_FACTOR_FLOOR,
    desk_comm_pct: DESK_COMM_PCT,
    relist_cost_usd: RELIST_COST_USD,
    war_risk_allowance_usd: WAR_RISK_ALLOWANCE_USD,
    port_costs_fallback_usd: PORT_COSTS_FALLBACK_USD,
    handling_rate_mt_d: HANDLING_RATE_MT_D,
    bunker_price_fallback_usd: BUNKER_PRICE_FALLBACK_USD,
    equal_cost_band_usd_day: EQUAL_COST_BAND_USD_DAY,
    geared_floor_mult: GEARED_FLOOR_MULT,
    reposition_cap_pct: REPOSITION_CAP_PCT,
    risk_track_months: RISK_TRACK_MONTHS,
    port_stay_speed_kn: PORT_STAY_SPEED_KN,
    continuity_days: CONTINUITY_DAYS,
    dwell_quarantine_d: DWELL_QUARANTINE_D,
    ...over,
  };
}
