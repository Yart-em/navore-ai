/**
 * The artifact contract between the offline bakery and the runtime.
 *
 * Everything the runtime needs is in here and nothing else: no network, no
 * filesystem, no clock. Same artifact + same query ⇒ identical result (spec §5.3).
 */

import type { LatLon } from "./geodesy";

/** A lat/lon rectangle. Longitude may be given "unwrapped" (e.g. 170 → 190). */
export interface Bbox {
  lat_min: number;
  lat_max: number;
  lon_min: number;
  lon_max: number;
}

/**
 * A man-made canal or an inland river-sea waterway: an explicit edge whose
 * endpoints are declared termini. The land between stays land in the mask, so the
 * gate is the *only* way through — closure is dropping one edge, not a barrier
 * rule (spec §3 B3).
 *
 * Inland waterways (Volga–Don, Volga–Baltic) are the same mechanism as a canal:
 * a real route that only *suitable* tonnage can use. The dimensional limits are
 * what make that true, so the Caspian is reachable for a river-sea coaster and
 * unreachable for a supramax without a single special case in the search.
 */
export interface Gate {
  id: string;
  name: string;
  /** [lat, lon] of the two canal termini, in the order the legs are reported. */
  terminus_a: LatLon;
  terminus_b: LatLon;
  /** True canal transit distance between the termini, nm. */
  canal_nm: number;
  /** Grid cell each terminus snapped to, and the snap distance added to the edge. */
  cell_a: number;
  cell_b: number;
  approach_a_nm: number;
  approach_b_nm: number;
  /** Total edge weight = approach_a + canal + approach_b. */
  edge_nm: number;
  max_draft_m: number | null;
  max_beam_m: number | null;
  max_loa_m: number | null;
  /**
   * Whether the gate may be used when the caller declares no vessel dimensions.
   *
   * True for the ocean canals every dry-bulk class transits (Suez, Panama).
   * FALSE for gates that most in-scope tonnage cannot use — Kiel at 9.5 m, the
   * Volga–Don at 3.6 m. Defaulting those open is a silent-wrong-number machine:
   * an unspecified query would route a laden panamax down the Volga and return a
   * confident short distance. Fail closed instead, and make the caller declare a
   * draught to unlock the unusual route.
   */
  default_open: boolean;
  /** Zone tag emitted in `via[]` when this gate is used. */
  zone: string;
  /**
   * "surveyed" for published canal lengths; "approximate" for summed river-leg
   * estimates. Carried into the build report so a soft number is never read as a
   * hard one.
   */
  distance_confidence?: "surveyed" | "approximate";
  /**
   * Declared but not wired into the graph — the reason is carried so the gate is
   * visibly inactive rather than silently missing.
   */
  disabled_reason?: string;
  notes?: string;
}

/** A named corridor, risk area, emission control area, or seasonal-ice region, matched at query time. */
export interface Zone {
  id: string;
  name: string;
  kind: "strait" | "risk" | "cape" | "ice" | "eca";
  boxes: Bbox[];
  /**
   * Excluded from the search unless the caller explicitly opts in via
   * `allow_zones`. This exists for the Arctic: at 0.25° the Northern Sea Route is
   * plain open water, so an unguarded graph happily returns Shanghai→Rotterdam
   * as ~7,200 nm over the top of Russia — a 30% under-estimate that no dry-bulk
   * desk would ever quote. Ice, escort and seasonality are out of scope for v1
   * (spec §2 non-goals), so the honest v1 answer is to make the Arctic
   * opt-in rather than to model it badly or to price it silently.
   */
  default_blocked?: boolean;
  notes?: string;
}

export interface PortSnap {
  /** UN/LOCODE. */
  code: string;
  name: string;
  lat: number;
  lon: number;
  /** Nearest navigable water cell. */
  cell: number;
  /** Distance from the declared position to that cell centre, nm. */
  snap_nm: number;
  /**
   * Which water body the port sits in: "ocean" for the world ocean, otherwise a
   * named inland basin ("caspian"). Reachability between basins is a gate
   * question, so a Caspian port is a normal port that happens to need a
   * river-capable vessel to trade outside its basin.
   */
  basin: string;
}

/**
 * Multiplicative corrections by leg class, fitted against the golden set.
 * Applied to the *raw* grid distance; `distance_nm_raw` is always reported too
 * so a consumer can see exactly what the correction did (spec §4).
 */
export interface Calibration {
  /** Applied to every route. */
  global: number;
  /** Extra factor for the coastal share of the path. */
  coastal: number;
  /** Extra factor for the open-ocean share of the path. */
  open_ocean: number;
  /** Canal gate distances are true transit figures — never scaled. */
  fitted_on: string;
  residual_median_pct: number | null;
  residual_max_pct: number | null;
}

export interface RoutingArtifact {
  /** Artifact semver + coastline data vintage, e.g. "1.0.0+ne10m-2024". */
  version: string;
  built_at: string;
  grid: { res: number; nx: number; ny: number };
  /** Base64 bitset, one bit per cell, 1 = navigable water. */
  water_b64: string;
  /** Base64 bitset, 1 = water cell within the coastal buffer (calibration only). */
  coastal_b64: string;
  gates: Gate[];
  zones: Zone[];
  ports: PortSnap[];
  calibration: Calibration;
  /** Cells forced to water because the raster closed a real strait (spec §3 B3). */
  carved_cells: { zone: string; cells: number[] }[];
  build: {
    source: string;
    land_cells: number;
    water_cells: number;
    ocean_cells: number;
    components: number;
    carved_total: number;
  };
}

// ---------------------------------------------------------------------------
// Runtime API (spec §4)
// ---------------------------------------------------------------------------

export type CanalId = "suez" | "panama" | "kiel" | "corinth" | "volga_don" | "volga_baltic";

export interface RouteOptions {
  avoid_canals?: CanalId[];
  /** Zone ids to route around entirely, e.g. ["red_sea"]. */
  avoid_zones?: string[];
  /**
   * Zone ids to *un*-block — only meaningful for zones marked default_blocked,
   * i.e. the Arctic. Opting in accepts that v1 prices no ice risk, no escort and
   * no seasonality on that leg.
   */
  allow_zones?: string[];
  /**
   * Vessel dimensions. Declaring them both *excludes* gates the vessel cannot
   * transit and *unlocks* the restricted inland gates (see Gate.default_open):
   * a 3.5 m-draught coaster can reach the Caspian, a supramax cannot.
   */
  max_draft_m?: number;
  max_beam_m?: number;
  max_loa_m?: number;
  /**
   * Include the cheapest alternative that avoids each canal actually used, so a
   * desk sees "Suez, or +N nm via Good Hope" without a second call.
   */
  with_alternatives?: boolean;
}

export interface RouteResult {
  distance_nm: number;
  distance_nm_raw: number;
  polyline: LatLon[];
  via: string[];
  zone_miles: Record<string, number>;
  alternatives?: { avoid: string; distance_nm: number }[];
  graph_version: string;
  distance_source: "navore-routing/v1";
}
