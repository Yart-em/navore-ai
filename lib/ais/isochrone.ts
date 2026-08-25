/**
 * X49.2 — CAPTURE BECOMES A BASIN-BUDGET ISOCHRONE, NOT RADIAL TRACES
 * (TIRYANDAFIL, 2026-08-13 — the SOW's corrected scheme).
 *
 * The defect: the order's capture was ONE great-circle circle
 * (reach_radius_nm, X42.20a). Great-circle ≤ sea distance always, so the
 * circle is a sound over-approximation as far as it reaches — but a radius
 * from the load port UNDER-reaches through chokepoints (a 10-day Tuapse
 * window must sweep through Suez into the northern Red Sea: a northbound
 * hull off Jeddah can make the cancelling; a radial circle from Tuapse
 * never buys there) and over-sweeps behind land barriers. Artem's
 * trace-the-farthest-dots scheme is the right object — an isochrone — but
 * ray-casting approximates it poorly: the reachable region by sea is wildly
 * non-convex behind chokepoints, and no +10% buffer fixes topology. The
 * rigorous version is a shortest-path DISTANCE FIELD over the chokepoint
 * graph, Dijkstra over basins:
 *
 *   nodes = the POL + chokepoints (the X49.1 CHOKEPOINT_TOLLS set —
 *           Bosphorus, Kerch, Suez — extended with the zero-toll topology
 *           straits the basins hang off: Gibraltar, Otranto, Sicily,
 *           Hormuz, and the X52.9.4 Americas gates Florida, Yucatán,
 *           Panama) + basin anchors (the named sea areas, the repo's own
 *           basin vocabulary: black_sea, east_med, …, and the X52.9.4
 *           Americas: us_gulf, us_east, n_brazil, w_s_america);
 *   edges = sea legs bought ONCE via vendorSeaRouteNm (the permanent
 *           sea_route_cache — a port-pair is bought once, ever; the buy
 *           belongs to this registration/commission path, which MAY spend
 *           vendor — X44.13b binds the price phase, never this one);
 *   budget D = band_speed × (cancelling − now − load_slack) in nm — the
 *           reachability module's own arithmetic (ballast days × class
 *           service speed), so D IS the legacy radius's number; what
 *           changes is where it is SPENT;
 *   spent along the graph: remaining budget at a node = D − sea-distance
 *           − the tolled chokepoints' TIME TOLLS converted to distance
 *           (dwell × band_speed — the X49.1 tolls, each charged once per
 *           path);
 *   the sweep = one circle PER BASIN whose remaining budget is positive —
 *           center the basin anchor, radius = min(remaining × 1.1, basin
 *           extent) (the +10% capture buffer survives, per basin).
 *
 * The walk follows the budget WHEREVER positive, through every chokepoint:
 * a Tuapse 10-day window leaves budget at Port Said, so the Red Sea IS
 * swept; China/Bangladesh-class far basins never enter — the budget is
 * exhausted two basins earlier. A dark vendor (no key, or every leg
 * unanswered) degrades to the legacy radial circle, NAMED — never silent.
 *
 * TRANSITING HULLS NEED NO SPECIAL CASE AT CAPTURE: by the triangle
 * inequality sea-dist(current → POL) ≤ dist(current → discharge) +
 * dist(discharge → POL), so any hull whose finish-voyage-then-ballast plan
 * makes the cancelling is necessarily inside the current-position
 * isochrone. Direction-away is the X43 behavioral step's kill, and the
 * honest ETA is X49.1's. Do NOT re-add a transit special case here —
 * capture stays a provable superset.
 *
 * Freshness parity with the radius it replaces: the set recomputes when
 * the order's inputs move (dates, ports, class) or when a previous pass
 * was cut incomplete; time-decay within unchanged inputs is the same
 * over-capture the radius always had (sound direction for capture).
 *
 * golden-QA loop 7 (2026-08-25, the live autopsy of run bc4560f0, order
 * 2495ce57 — Novo→Bizerte wheat SPOT, 32 golden hulls NOWHERE): the basin
 * EXTENTS are re-measured as the anchor-to-basin-edge max span (the basis
 * rides per basin below) — the live run's east_med circle (420 nm) could
 * not paint its own basin's eastern shore (the Crete-side anchor alone
 * stands 498 nm off the Beirut roads), and the central Mediterranean had
 * NO basin at all: a hull in the Malta channel (33.03, 16.99) stood 435 nm
 * off the east_med anchor and 674 nm off the west_med one — outside both
 * circles, captured by nothing. An extent too small to cover its own basin
 * is a topology bug, named as such; the cap's purpose stands — a fat
 * budget paints the sea, never the land behind it.
 */

import { CHOKEPOINT_TOLLS, chokepointCrossings } from "@/lib/engine/matching/sea-gate";
import { greatCircleNm } from "@/lib/engine/routing/geodesy";
import { pool } from "@/lib/concurrency";
import { portCoordsAny, reachabilityRadiusNm, REACH_OPS_BUFFER_DAYS } from "@/lib/ais/reachability";
import { vendorSeaRouteNm, type SeaRouteEnd } from "@/lib/ais/sea-route";
import type { SupabaseClient } from "@supabase/supabase-js";

/* ── the doctrine: nodes ─────────────────────────────────────────────── */

/** A chokepoint graph node. tollDays for suez/bosphorus/kerch come from the
 *  X49.1 CHOKEPOINT_TOLLS (ONE doctrine home — never re-stated here); the
 *  extensions are ZERO-toll topology straits: no convoy-class staging, but
 *  the basins behind them hang off the path through them. */
export interface IsoChokepoint { key: string; label: string; lat: number; lon: number }

const X49_1_TOLL_KEYS = ["bosphorus", "kerch", "suez"] as const;

export const ISOCHRONE_CHOKEPOINTS: IsoChokepoint[] = [
  { key: "bosphorus", label: "Bosphorus / Istanbul strait", lat: 41.10, lon: 29.10 },
  { key: "kerch", label: "Kerch strait", lat: 45.40, lon: 36.70 },
  { key: "suez", label: "Suez canal (mid-canal)", lat: 30.60, lon: 32.35 },
  { key: "gibraltar", label: "Gibraltar strait", lat: 35.95, lon: -5.60 },
  { key: "otranto", label: "Otranto strait (the Adriatic's gate)", lat: 40.20, lon: 19.00 },
  { key: "sicily", label: "Tunis / Sicily channel (East/West Med divider)", lat: 37.30, lon: 11.00 },
  { key: "hormuz", label: "Hormuz strait (the Gulf's gate)", lat: 26.55, lon: 56.30 },
  // X52.9.4: the Americas gates — ZERO-toll topology straits, the same kind
  // as gibraltar/otranto/sicily/hormuz. The X49.1 tolled set
  // (bosphorus/kerch/suez) is unchanged in kind.
  { key: "florida", label: "Strait of Florida (US East ↔ US Gulf gate)", lat: 24.50, lon: -81.50 },
  { key: "yucatan", label: "Yucatán channel (the Gulf ↔ Caribbean gate)", lat: 21.80, lon: -85.90 },
  { key: "panama", label: "Panama canal (Caribbean ↔ Pacific gate)", lat: 9.35, lon: -79.90 },
];

/** The basin anchors — the named sea areas the desk sweeps, in the repo's
 *  own basin vocabulary (ranges.ts keys, sweep_geometry/basin_fleets
 *  labels). extentNm caps a basin's circle at the basin's own size: a fat
 *  remaining budget paints the sea, never the land behind it.
 *
 *  golden-QA loop 7: every extent is re-measured as the anchor-to-basin-edge
 *  MAX SPAN in great-circle nm (the capture membership test's own
 *  arithmetic — routing/geodesy); the basis rides per basin. An extent
 *  below its own basin's span is a topology bug (east_med/west_med grew;
 *  central_med was missing outright). Where a far shore exceeds the cap
 *  that stands, the cap is a named bound — gate-approach water the corridor
 *  chain owns, or a coast no one circle honestly paints — never a silent
 *  under-reach of the basin's own sea. */
export interface IsoBasin { key: string; label: string; lat: number; lon: number; extentNm: number }

export const ISOCHRONE_BASINS: IsoBasin[] = [
  // anchor → own edges: Batumi bight 356 · Odessa 221 · Bosphorus exit 266 — 600 covers every shore (over-capture at the home sea is the sound direction)
  { key: "black_sea", label: "Black Sea", lat: 43.50, lon: 34.00, extentNm: 600 },
  { key: "azov", label: "Sea of Azov", lat: 46.00, lon: 37.00, extentNm: 160 }, // Taganrog 106 — covered with margin
  { key: "marmara", label: "Sea of Marmara", lat: 40.85, lon: 28.40, extentNm: 90 }, // Gallipoli (W end) 82 — covered
  { key: "aegean", label: "Aegean", lat: 38.20, lon: 25.00, extentNm: 220 }, // Rhodes corner 191 — covered
  { key: "adriatic", label: "Adriatic", lat: 42.50, lon: 17.00, extentNm: 360 }, // Trieste 235 — covered
  // 420 → 540 (loop 7): the Crete-side anchor to its OWN eastern shore — Beirut 498, Mersin 463, Latakia 514, Iskenderun 531. The old cap sat BELOW the basin's own span: a topology bug, the golden hulls' NOWHERE
  { key: "east_med", label: "East Mediterranean", lat: 34.60, lon: 25.50, extentNm: 540 },
  // the loop-7 MISSING basin — the Malta channel / Sicily south sat in NO circle (435 nm off the east_med anchor, 674 off the west_med one). Anchor → own edges: the channel point (33.03, 16.99) 204 · the Ionian mouth 200 · the Sicily-channel mouth 186 · the Tripoli shore 171
  { key: "central_med", label: "Central Mediterranean (Malta channel / Sicily south)", lat: 35.60, lon: 14.30, extentNm: 210 },
  // 450 → 500 (loop 7): the anchor to its own western gate water — Gibraltar 497, the Alboran mouth 469; the old cap stopped short of the basin's own edge
  { key: "west_med", label: "West Mediterranean", lat: 37.80, lon: 4.50, extentNm: 500 },
  // anchor mid-sea → the Suez roads 495 — the canal end the budget enters through, covered with margin. The Bab el Mandeb end (707) is the far gate's approach: no hull there makes a cancelling whose budget walked IN through Suez
  { key: "red_sea", label: "Red Sea", lat: 23.00, lon: 37.50, extentNm: 550 },
  { key: "arabian_sea", label: "Arabian Sea", lat: 18.00, lon: 63.00, extentNm: 600 }, // Karachi 471 · the Oman elbow 417 — covered; the Horn-side approach (774) is the corridor's water
  { key: "gulf", label: "The Gulf", lat: 26.50, lon: 52.00, extentNm: 420 }, // Kuwait 274 — covered
  { key: "n_europe", label: "N Europe / Channel / North Sea", lat: 53.50, lon: 2.00, extentNm: 500 }, // Shetland 410 · the Skaw 385 — covered
  { key: "baltic", label: "Baltic", lat: 57.00, lon: 19.50, extentNm: 420 }, // Danish straits 290 · Gdansk 158 — covered; the Bothnian Bay's far north (511) is the one-circle bound on a 700 nm gulf, named
  { key: "w_africa", label: "West Africa", lat: 12.50, lon: -17.50, extentNm: 600 }, // the Senegal-bulge anchor: Conakry 283 — covered; the Canaries approach (944) is the inter-basin Atlantic, not this basin's shore
  { key: "bay_of_bengal", label: "Bay of Bengal", lat: 15.00, lon: 88.00, extentNm: 550 }, // Hugli 408 · the Bay's south boundary (8°N) 436 — covered
  // X52.9.4: the Americas — the basin gap that kept Americas-load boards
  // unsound. US Gulf, US East, N Brazil, and W Coast S.A. (the Pacific
  // side, reachable only through Panama from the Atlantic graph).
  { key: "us_gulf", label: "US Gulf", lat: 27.50, lon: -90.00, extentNm: 450 }, // Brownsville 398 · Tampa 383 — covered; the Keys (483) are the gate's approach
  { key: "us_east", label: "US East Coast", lat: 34.00, lon: -73.00, extentNm: 500 }, // Norfolk 228 covered; the coast's ends (Miami 615 · Nova Scotia 771) are the one-circle-per-basin bound, named
  { key: "n_brazil", label: "North Brazil", lat: -1.00, lon: -44.00, extentNm: 550 }, // Amazon mouth 248 covered; the Recife end (691) the same named bound
  { key: "w_s_america", label: "West Coast South America", lat: -12.00, lon: -77.50, extentNm: 600 }, // the Chilean wall (Valparaíso 1,301) is a 3,000 nm coast no single circle honestly paints — the corridor chain paints the rest
];

/** The static corridor edges (node keys). Each is ONE cached vendor route,
 *  bought once EVER and shared by every order — the per-POL marginal cost
 *  is only the POL's own spokes. The corridors are redundant by design
 *  (a spoke the vendor cannot place leaves the chain path standing). */
export const ISOCHRONE_STATIC_EDGES: [string, string][] = [
  ["black_sea", "bosphorus"],
  ["black_sea", "kerch"],
  ["kerch", "azov"],
  ["bosphorus", "marmara"],
  ["marmara", "aegean"],
  ["aegean", "east_med"],
  ["aegean", "otranto"],
  ["east_med", "otranto"],
  ["otranto", "adriatic"],
  ["east_med", "sicily"],
  // golden-QA loop 7: the central Med's corridors — the Malta-channel basin
  // hangs between the east basin, the Sicily divider and the west basin
  // (the module's redundant-by-design shape: a leg the vendor cannot place
  // leaves the chain path standing). Zero-toll open water — the X49.1
  // tolled set (bosphorus/kerch/suez) is unchanged in kind.
  ["east_med", "central_med"],
  ["central_med", "sicily"],
  ["central_med", "west_med"],
  ["sicily", "west_med"],
  ["west_med", "gibraltar"],
  ["gibraltar", "w_africa"],
  ["gibraltar", "n_europe"],
  ["n_europe", "baltic"],
  ["east_med", "suez"],
  ["suez", "red_sea"],
  ["red_sea", "arabian_sea"],
  ["arabian_sea", "hormuz"],
  ["hormuz", "gulf"],
  ["arabian_sea", "bay_of_bengal"],
  // X52.9.4: the Americas corridors — the transatlantic legs and the
  // in-Americas chain, same shape as the existing corridors (each is ONE
  // cached vendor route, bought once EVER; tolls unchanged in kind — the
  // new gates are zero-toll topology straits).
  ["gibraltar", "us_east"],
  ["us_east", "florida"],
  ["florida", "us_gulf"],
  ["us_gulf", "yucatan"],
  ["yucatan", "n_brazil"],
  ["n_brazil", "w_africa"],
  ["yucatan", "panama"],
  ["panama", "w_s_america"],
];

/** The POL's spokes: every chokepoint + the N nearest basin anchors (the
 *  home waters — the honest direct distance, so the home basin never pays
 *  a corridor detour). 10 + 2 = 12 cached routes per POL, bought once, ever. */
export const ISOCHRONE_POL_BASIN_SPOKES = 2;

/** The buy budget per walk: a hard cap on NEW vendor legs in one pass
 *  (≥ the whole graph's 44 legs — 32 corridors + 10 chokepoint spokes + 2
 *  basin spokes — so a first-ever pass completes) plus a
 *  wall-clock bound. A cut pass persists complete:false and the NEXT
 *  commission finishes the field — the cache makes the walk resumable. */
export const ISOCHRONE_MAX_BUYS = 48;
export const ISOCHRONE_BUDGET_MS = 25_000;

/* ── the persisted shape (cargo_orders.reach_basins, 0118) ──────────── */

export interface ReachBasinEntry {
  basin: string;
  label: string;
  center: { lat: number; lon: number };
  radius_nm: number;
  /** the node/budget/toll provenance — remaining = budget_nm − dist_nm − toll_nm */
  remaining_budget_nm: number;
  dist_nm: number;
  toll_nm: number;
  /** the chokepoints the cheapest path transited, in order (tolls named in toll_nm) */
  via: string[];
  extent_nm: number;
}

export interface ReachBasinsDoc {
  version: 1;
  computed_at: string;
  source: "isochrone";
  /** the walk finished the whole graph — consumers refuse a partial field
   *  (a partial field under-sweeps, and under-capture is the one unsound
   *  direction; the legacy radius carries those orders, named) */
  complete: boolean;
  pol: { lat: number; lon: number; label: string };
  cancelling: string;
  budget_nm: number;
  speed_kn: number;
  load_slack_days: number;
  legs: { bought: number; cache: number; failed: string[] };
  inputs: { laycan_to: string | null; load_port: string | null; vessel_class: string | null };
  basins: ReachBasinEntry[];
  notes: string[];
}

/** The route seam — production wires vendorSeaRouteNm (cache-first, buys
 *  allowed on this path), the tests drive fixtures. A null is a leg the
 *  vendor could not answer, never a fetch by the caller. */
export type IsochroneRouteFn = (
  from: { lat: number; lon: number },
  to: { lat: number; lon: number },
) => Promise<{ nm: number; waypoints: [number, number][] | null; source: "cache" | "datalastic" } | null>;

/* ── the budget walk ─────────────────────────────────────────────────── */

interface WalkNode { key: string; kind: "pol" | "chokepoint" | "basin"; label: string; lat: number; lon: number }

const round = (n: number) => Math.round(n);

/**
 * The graph walk, pure given its legs. Budget D nm from the POL; Dijkstra
 * over (node, toll-mask) so each tolled chokepoint is charged ONCE per path
 * however many edges cross it (a leg ending inside a strait and the next
 * leg leaving it are ONE transit). remaining(basin) = D − min-cost; the
 * sweep circle is min(remaining × 1.1, extent) when positive.
 */
export function budgetWalk(opts: {
  pol: { lat: number; lon: number; label: string };
  budgetNm: number;
  speedKn: number;
  /** resolved legs, keyed "a|b" (node keys; "pol" for the load port) */
  legs: Map<string, { nm: number; waypoints: [number, number][] | null }>;
}): { basins: ReachBasinEntry[]; excluded: { basin: string; reason: string }[] } {
  const tollDays = new Map(CHOKEPOINT_TOLLS.map((t) => [t.key, t.days]));
  const tollKeys = CHOKEPOINT_TOLLS.map((t) => t.key);
  const tollBit = (key: string) => 1 << tollKeys.indexOf(key);

  const nodes = new Map<string, WalkNode>();
  nodes.set("pol", { key: "pol", kind: "pol", label: opts.pol.label, lat: opts.pol.lat, lon: opts.pol.lon });
  for (const c of ISOCHRONE_CHOKEPOINTS) nodes.set(c.key, { key: c.key, kind: "chokepoint", label: c.label, lat: c.lat, lon: c.lon });
  for (const b of ISOCHRONE_BASINS) nodes.set(b.key, { key: b.key, kind: "basin", label: b.label, lat: b.lat, lon: b.lon });

  // the POL's spokes: every chokepoint + the nearest basin anchors
  const nearestBasins = [...ISOCHRONE_BASINS]
    .map((b) => ({ key: b.key, d: greatCircleNm([opts.pol.lat, opts.pol.lon], [b.lat, b.lon]) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, ISOCHRONE_POL_BASIN_SPOKES)
    .map((x) => x.key);
  const edgePairs: [string, string][] = [
    ...ISOCHRONE_STATIC_EDGES,
    ...ISOCHRONE_CHOKEPOINTS.map((c): [string, string] => ["pol", c.key]),
    ...nearestBasins.map((k): [string, string] => ["pol", k]),
  ];

  // adjacency with per-edge cost parts: sea-nm + the tolled crossings detected
  // on the leg (X49.1 detection verbatim) ∪ the tolled endpoint (strait entry)
  const adj = new Map<string, { to: string; nm: number; tollBits: number }[]>();
  const addEdge = (a: string, b: string) => {
    const leg = opts.legs.get(`${a}|${b}`) ?? opts.legs.get(`${b}|${a}`);
    if (!leg) return; // an unanswered leg is an absent edge (named by the caller)
    const na = nodes.get(a)!, nb = nodes.get(b)!;
    const crossed = chokepointCrossings({ lat: na.lat, lon: na.lon }, { lat: nb.lat, lon: nb.lon }, leg.waypoints);
    let bits = 0;
    const seen = new Set<string>();
    for (const c of crossed) { bits |= tollBit(c.key); seen.add(c.key); }
    for (const end of [a, b]) {
      if (tollDays.has(end) && !seen.has(end)) { bits |= tollBit(end); seen.add(end); }
    }
    (adj.get(a) ?? adj.set(a, []).get(a)!).push({ to: b, nm: leg.nm, tollBits: bits });
    (adj.get(b) ?? adj.set(b, []).get(b)!).push({ to: a, nm: leg.nm, tollBits: bits });
  };
  for (const [a, b] of edgePairs) addEdge(a, b);

  // Dijkstra over (node, tollMask): edge cost = nm + NEW tolls × speed × 24
  const tollNmPerDay = opts.speedKn * 24;
  const best = new Map<string, number>(); // `${node}:${mask}` → cost
  const prev = new Map<string, string>(); // state → previous state
  const start = "pol:0";
  best.set(start, 0);
  // small graph (~22 nodes × 2^3 masks) — an array frontier is plenty
  const queue: { state: string; cost: number }[] = [{ state: start, cost: 0 }];
  while (queue.length) {
    queue.sort((a, b) => a.cost - b.cost);
    const { state, cost } = queue.shift()!;
    if (cost > (best.get(state) ?? Infinity)) continue;
    const cut = state.lastIndexOf(":");
    const node = state.slice(0, cut);
    const mask = Number(state.slice(cut + 1));
    for (const e of adj.get(node) ?? []) {
      const newTollDays = tollKeys.reduce((s, k, i) => s + ((e.tollBits & ~mask) & (1 << i) ? tollDays.get(k)! : 0), 0);
      const step = e.nm + newTollDays * tollNmPerDay;
      const nMask = mask | e.tollBits;
      const nState = `${e.to}:${nMask}`;
      const nCost = cost + step;
      if (nCost < (best.get(nState) ?? Infinity)) {
        best.set(nState, nCost);
        prev.set(nState, state);
        queue.push({ state: nState, cost: nCost });
      }
    }
  }

  const basins: ReachBasinEntry[] = [];
  const excluded: { basin: string; reason: string }[] = [];
  for (const b of ISOCHRONE_BASINS) {
    // the cheapest state landing on this basin, any mask
    let bestState: string | null = null;
    let bestCost = Infinity;
    for (const [state, cost] of best) {
      if (state.slice(0, state.lastIndexOf(":")) === b.key && cost < bestCost) { bestCost = cost; bestState = state; }
    }
    if (bestState == null) {
      excluded.push({ basin: b.key, reason: "no resolved path (a vendor-dark leg cut the graph) — not swept" });
      continue;
    }
    const remaining = opts.budgetNm - bestCost;
    if (remaining <= 0) {
      excluded.push({
        basin: b.key,
        reason: `budget exhausted: ${round(bestCost).toLocaleString()} nm all-in vs ${round(opts.budgetNm).toLocaleString()} nm — never swept (the budget decides, X49.2)`,
      });
      continue;
    }
    // reconstruct the node path for the via-chokepoint provenance
    const path: string[] = [];
    for (let s: string | undefined = bestState; s; s = prev.get(s)) path.unshift(s.slice(0, s.lastIndexOf(":")));
    const via = path.filter((n) => ISOCHRONE_CHOKEPOINTS.some((c) => c.key === n));
    const mask = Number(bestState.slice(bestState.lastIndexOf(":") + 1));
    const tollNm = tollKeys.reduce((s, k, i) => s + (mask & (1 << i) ? tollDays.get(k)! * tollNmPerDay : 0), 0);
    basins.push({
      basin: b.key,
      label: b.label,
      center: { lat: b.lat, lon: b.lon },
      radius_nm: round(Math.min(remaining * 1.1, b.extentNm)),
      remaining_budget_nm: round(remaining),
      dist_nm: round(bestCost - tollNm),
      toll_nm: round(tollNm),
      via,
      extent_nm: b.extentNm,
    });
  }
  return { basins, excluded };
}

/* ── compute + persist ───────────────────────────────────────────────── */

/**
 * The order's basin set, computed: budget from the cancelling (the
 * reachability module's own arithmetic — D IS the legacy radius's number),
 * the graph legs bought through the route seam (budgeted, named), the walk
 * run. A dark vendor (not one leg answered) returns doc:null — the caller
 * keeps the legacy radial circle, and the note NAMES the fallback.
 */
export async function computeReachBasins(opts: {
  pol: { lat: number; lon: number; label: string };
  laycan_to: string;
  vessel_class?: string | null;
  now?: Date;
  route: IsochroneRouteFn;
  budgetMs?: number;
  maxBuys?: number;
}): Promise<{ doc: ReachBasinsDoc | null; notes: string[] }> {
  const notes: string[] = [];
  const r = reachabilityRadiusNm({ laycan_to: opts.laycan_to, vessel_class: opts.vessel_class ?? null, now: opts.now });
  if ("error" in r) { notes.push(`reach isochrone: ${r.error}`); return { doc: null, notes }; }
  const budgetNm = r.radius_nm;
  const speedKn = r.speed_kn;
  notes.push(...r.notes.map((n) => `isochrone budget: ${n}`));

  // every leg the walk can ask for: the static corridors (bought once EVER,
  // shared) + this POL's spokes (once per POL)
  const nodesByKey = new Map<string, { lat: number; lon: number }>();
  nodesByKey.set("pol", { lat: opts.pol.lat, lon: opts.pol.lon });
  for (const c of ISOCHRONE_CHOKEPOINTS) nodesByKey.set(c.key, { lat: c.lat, lon: c.lon });
  for (const b of ISOCHRONE_BASINS) nodesByKey.set(b.key, { lat: b.lat, lon: b.lon });
  const nearestBasins = [...ISOCHRONE_BASINS]
    .map((b) => ({ key: b.key, d: greatCircleNm([opts.pol.lat, opts.pol.lon], [b.lat, b.lon]) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, ISOCHRONE_POL_BASIN_SPOKES)
    .map((x) => x.key);
  const wanted: [string, string][] = [
    ...ISOCHRONE_STATIC_EDGES,
    ...ISOCHRONE_CHOKEPOINTS.map((c): [string, string] => ["pol", c.key]),
    ...nearestBasins.map((k): [string, string] => ["pol", k]),
  ];

  const legs = new Map<string, { nm: number; waypoints: [number, number][] | null }>();
  const failed: string[] = [];
  let bought = 0, cached = 0, cut = false;
  const budgetMs = opts.budgetMs ?? ISOCHRONE_BUDGET_MS;
  const maxBuys = opts.maxBuys ?? ISOCHRONE_MAX_BUYS;
  const deadline = Date.now() + budgetMs;
  await pool(wanted, 6, async ([a, b]) => {
    if (legs.has(`${a}|${b}`) || legs.has(`${b}|${a}`)) return;
    if (cut || Date.now() >= deadline) { cut = true; return; }
    if (bought >= maxBuys) { cut = true; return; }
    const na = nodesByKey.get(a)!, nb = nodesByKey.get(b)!;
    let leg: Awaited<ReturnType<IsochroneRouteFn>> = null;
    try {
      leg = await opts.route(na, nb);
    } catch {
      leg = null; // a vendor error on one pair is an absent edge, never a crashed registration
    }
    if (leg == null) { failed.push(`${a}|${b}`); return; }
    if (leg.source === "datalastic") bought++;
    else cached++;
    legs.set(`${a}|${b}`, { nm: leg.nm, waypoints: leg.waypoints ?? null });
  });
  if (cut) notes.push(`reach isochrone: the leg-buy budget cut the pass (${bought} bought, ${cached} cached, ${Math.round(budgetMs / 1000)} s / ${maxBuys} buys) — persisted complete:false; the NEXT commission finishes the field from the cache (the buy is resumable, never re-bought)`);
  if (failed.length) notes.push(`reach isochrone: ${failed.length} leg(s) unanswered by the vendor (${failed.slice(0, 3).join(", ")}${failed.length > 3 ? ", …" : ""}) — absent edges, named; the corridor chains stand in where they can`);

  if (legs.size === 0) {
    notes.push(`reach isochrone UNAVAILABLE — the vendor answered NO graph leg (dark or unconfigured); capture stays on the legacy radial circle (reach_radius_nm — the NAMED radial fallback, X49.2)`);
    return { doc: null, notes };
  }

  const walk = budgetWalk({ pol: opts.pol, budgetNm, speedKn, legs });
  const complete = !cut && failed.length === 0;
  for (const x of walk.excluded) notes.push(`reach isochrone: ${x.basin} — ${x.reason}`);
  notes.push(
    `reach isochrone (X49.2): budget ${round(budgetNm).toLocaleString()} nm (${speedKn} kn class service speed, cancelling ${opts.laycan_to}, load slack ${REACH_OPS_BUFFER_DAYS} d) walked the chokepoint graph — ` +
    `${walk.basins.length} basin circle(s): ${walk.basins.map((b) => `${b.basin} ${b.radius_nm} nm (remaining ${b.remaining_budget_nm.toLocaleString()}${b.via.length ? `, via ${b.via.join("→")}` : ""})`).join("; ")}`,
  );

  const doc: ReachBasinsDoc = {
    version: 1,
    computed_at: (opts.now ?? new Date()).toISOString(),
    source: "isochrone",
    complete,
    pol: { lat: opts.pol.lat, lon: opts.pol.lon, label: opts.pol.label },
    cancelling: opts.laycan_to,
    budget_nm: round(budgetNm),
    speed_kn: speedKn,
    load_slack_days: REACH_OPS_BUFFER_DAYS,
    legs: { bought, cache: cached, failed },
    inputs: { laycan_to: opts.laycan_to, load_port: opts.pol.label, vessel_class: opts.vessel_class ?? null },
    basins: walk.basins,
    notes,
  };
  return { doc, notes };
}

/**
 * X42.20(a)'s successor write path (X49.2): compute + persist the order's
 * basin set when missing, stale, or incomplete. The legacy reach_radius_nm
 * keeps being written by ensureReachRadius right beside this — it is the
 * named radial fallback for a dark vendor, and the pre-0118 orders' only
 * circle. X55.5: the persisted DOC rides the return (the lane entry ensure
 * updates its in-memory order copy from it — a budget-cut field persists
 * complete:false and consumers REFUSE it, so only the doc says which), and
 * `persist:false` computes-without-writing for the backfill's dry run.
 */
export async function ensureReachBasins(
  db: { from: (t: string) => unknown },
  order: { id: string; laycan_to?: string | null; load_port?: string | null; reach_basins?: unknown; terms?: unknown },
  opts: { route?: IsochroneRouteFn; budgetMs?: number; maxBuys?: number; now?: Date; persist?: boolean } = {},
): Promise<{ basins: ReachBasinEntry[] | null; doc: ReachBasinsDoc | null; source: "isochrone" | "radial_fallback" | "unavailable"; notes: string[]; recomputed: boolean }> {
  const terms = (order.terms ?? {}) as Record<string, unknown>;
  const vesselClass = (terms.vessel_class as string | null) ?? null;
  const laycanTo = order.laycan_to ?? null;
  const loadPort = order.load_port ?? null;
  const stored = readReachBasinsDoc(order.reach_basins);
  const inputsMatch =
    stored != null &&
    stored.inputs.laycan_to === laycanTo && stored.inputs.load_port === loadPort && stored.inputs.vessel_class === vesselClass;
  if (stored && inputsMatch && stored.complete && stored.basins.length > 0) {
    return { basins: stored.basins, doc: stored, source: "isochrone", notes: [], recomputed: false };
  }
  if (!laycanTo || !loadPort) {
    return { basins: null, doc: null, source: "unavailable", notes: ["reach isochrone: no laycan_to or no load_port — the budget needs a cancelling and the graph a POL (same inputs as the radius)"], recomputed: false };
  }
  const pol = await portCoordsAny(db as never, loadPort); // X42.27(c): the artifact, then the gazetteer — never a guessed POL
  if (!pol) {
    return { basins: null, doc: null, source: "unavailable", notes: [`reach isochrone: load_port ${loadPort} has no coordinates — no graph walk, never a guessed POL`], recomputed: false };
  }
  const route: IsochroneRouteFn = opts.route ?? (async (from, to) => {
    const vr = await vendorSeaRouteNm(db as never as SupabaseClient, from as SeaRouteEnd, to as SeaRouteEnd);
    return vr == null ? null : { nm: vr.distance_nm, waypoints: vr.waypoints, source: vr.source };
  });
  const { doc, notes } = await computeReachBasins({
    pol: { ...pol, label: loadPort }, laycan_to: laycanTo, vessel_class: vesselClass,
    route, now: opts.now, budgetMs: opts.budgetMs, maxBuys: opts.maxBuys,
  });
  if (doc == null) return { basins: null, doc: null, source: "radial_fallback", notes, recomputed: false };
  // X55.5: the one-off backfill's DRY RUN computes the full field (the vendor
  // legs it rode stay in the permanent sea_route_cache either way) but writes
  // NOTHING to the order — the report names what an apply would stamp.
  if (opts.persist === false) {
    return { basins: doc.basins, doc, source: "isochrone", notes: [...notes, "dry-run: the basin set computed but NOTHING was persisted (persist:false)"], recomputed: true };
  }
  const { error } = await (db.from("cargo_orders") as never as {
    update: (v: Record<string, unknown>) => { eq: (c: string, v: string) => Promise<{ error: { message: string } | null }> };
  }).update({ reach_basins: doc }).eq("id", order.id);
  if (error) return { basins: null, doc: null, source: "unavailable", notes: [...notes, `reach_basins write failed: ${error.message}`], recomputed: false };
  if (stored && !inputsMatch) notes.push("reach isochrone recomputed — the order's dates or ports changed since the stored set");
  else if (stored && !stored.complete) notes.push("reach isochrone completed — the prior pass was budget-cut; the cache finished the field");
  return { basins: doc.basins, doc, source: "isochrone", notes, recomputed: true };
}

/* ── the consumers' reads ────────────────────────────────────────────── */

/** The stored doc, shape-checked. Anything drifted reads as absent — the
 *  caller falls back to the legacy radius, named. */
export function readReachBasinsDoc(raw: unknown): ReachBasinsDoc | null {
  const d = raw as ReachBasinsDoc | null;
  if (d == null || typeof d !== "object" || d.version !== 1 || d.source !== "isochrone") return null;
  if (!Array.isArray(d.basins)) return null;
  for (const b of d.basins) {
    if (typeof b?.basin !== "string" || typeof b?.radius_nm !== "number" || typeof b?.center?.lat !== "number" || typeof b?.center?.lon !== "number") return null;
  }
  return d;
}

/** The basin circles a consumer may SWEEP — a complete stored set only
 *  (a partial field under-sweeps; under-capture is the unsound direction). */
export function readReachBasins(raw: unknown): ReachBasinEntry[] | null {
  const d = readReachBasinsDoc(raw);
  if (!d || !d.complete || d.basins.length === 0) return null;
  return d.basins;
}

/** One capture circle — a basin's, or the legacy radial one (basin null). */
export interface CaptureCircle { lat: number; lon: number; radius_nm: number; basin: string | null }

/** The order's capture set: the basin circles when a complete isochrone is
 *  stored, else the ONE legacy radial circle; null when neither exists. */
export function orderCaptureCircles(order: {
  load_lat?: number | null; load_lon?: number | null; reach_radius_nm?: number | null; reach_basins?: unknown;
}): CaptureCircle[] | null {
  const basins = readReachBasins(order.reach_basins);
  if (basins) return basins.map((b) => ({ lat: b.center.lat, lon: b.center.lon, radius_nm: b.radius_nm, basin: b.basin }));
  if (order.load_lat != null && order.load_lon != null && order.reach_radius_nm != null) {
    return [{ lat: order.load_lat, lon: order.load_lon, radius_nm: order.reach_radius_nm, basin: null }];
  }
  return null;
}

/** Inside ANY capture circle — the union membership test the circle read,
 *  the dest-capture binding and the tests share. */
export function inCaptureSet(circles: CaptureCircle[], lat: number, lon: number): boolean {
  return circles.some((c) => greatCircleNm([c.lat, c.lon], [lat, lon]) <= c.radius_nm);
}
