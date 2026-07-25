/**
 * Deterministic sea-routing v0 — waypoint graph + Dijkstra over great-circle legs.
 * NO LLM, versioned, unit-testable (SOW principle 3).
 *
 * HONESTY FLAG: distances are routing-graph approximations (±5–10% possible on
 * complex coasts). Replacement path per SOW: searoute → Netpas. Every output
 * carries distance_source so consumers know exactly what they got.
 */

export interface RouteResult {
  distance_nm: number;
  waypoints: string[];
  via_suez: boolean;
  via_panama: boolean;
  path_coords: [number, number][]; // [lat, lon] for weather sampling
  distance_source: string;
}

const NODES: Record<string, [number, number]> = {
  // dry-bulk ports (v0 seed — ports table is the durable home)
  BRSSZ: [-23.96, -46.33], BRITZ: [-2.58, -44.37], ARBUE: [-34.6, -58.67],
  ZADUR: [-29.87, 31.05], EGALY: [31.2, 29.9], ILHFA: [32.8, 35.0],
  TRISK: [36.6, 36.1], PLGDN: [54.4, 18.7], NLRTM: [51.95, 4.1],
  DEBRV: [53.5, 8.1], USHOU: [29.7, -95.3], USNOR: [36.9, -76.3],
  COCTG: [10.4, -75.5], SGSIN: [1.26, 103.8], AEFUJ: [25.1, 56.4],
  INMUN: [22.7, 69.7], CNSHA: [31.2, 121.5], AUPHE: [-20.3, 118.6],
  // chokepoints / coastal waypoints
  GIB: [35.97, -5.55], DOVER: [51.0, 1.45], SKAW: [57.72, 10.6],
  SUEZN: [31.3, 32.35], SUEZS: [29.93, 32.55], ADEN: [12.65, 45.0],
  HORMUZ: [26.6, 56.25], MALACCA: [1.43, 102.89],
  PANN: [9.35, -79.9], PANS: [8.92, -79.52],
  GOODHOPE: [-34.9, 19.9], BOSPH: [41.12, 29.08],
  RECIFE: [-8.05, -34.9], TRINIDAD: [10.6, -61.3],
};

const CANAL_EDGES: [string, string, number][] = [
  ["SUEZN", "SUEZS", 105], // ~193 km
  ["PANN", "PANS", 44],    // ~82 km
];

// long open-ocean legs the distance threshold would miss
const EXCEPTION_EDGES: [string, string][] = [
  ["ARBUE", "GOODHOPE"], ["BRSSZ", "GOODHOPE"], ["GOODHOPE", "AUPHE"],
  ["MALACCA", "ADEN"], ["ZADUR", "ADEN"], ["USNOR", "GIB"], ["USHOU", "GIB"],
  ["CNSHA", "MALACCA"], ["GIB", "SUEZN"], ["TRINIDAD", "PANN"],
  ["BRSSZ", "GIB"], ["BRITZ", "GIB"], ["RECIFE", "GIB"], // trans-Atlantic
  ["PANS", "CNSHA"], ["PANS", "SGSIN"], ["PANS", "AUPHE"], // transpacific
];

const AUTO_EDGE_MAX_NM = 2800;

// Canal barrier rules: pairs crossing a barrier may ONLY connect through the
// canal nodes — otherwise Dijkstra invents land/chokepoint shortcuts and the
// engine silently drops canal dues + war-risk exposure (caught in smoke test:
// ADEN→EGALY direct edge bypassed Suez entirely).
const NORTH_OF_SUEZ = new Set(["EGALY", "ILHFA", "TRISK", "PLGDN", "NLRTM", "DEBRV", "GIB", "DOVER", "SKAW", "SUEZN", "BOSPH"]);
const SOUTH_OF_SUEZ = new Set(["SUEZS", "ADEN", "HORMUZ", "AEFUJ", "INMUN", "SGSIN", "MALACCA", "CNSHA", "AUPHE", "ZADUR", "GOODHOPE"]);

function crossesSuezBarrier(a: string, b: string): boolean {
  const pair = new Set([a, b]);
  if (pair.has("SUEZN") && pair.has("SUEZS")) return false; // the canal itself
  return (
    (NORTH_OF_SUEZ.has(a) && SOUTH_OF_SUEZ.has(b)) ||
    (NORTH_OF_SUEZ.has(b) && SOUTH_OF_SUEZ.has(a))
  );
}

// Panama barrier: Atlantic-Americas ↔ Pacific pairs may ONLY connect via
// PANN↔PANS (same failure mode as Suez — caught USHOU→PANS bypass).
const ATLANTIC_AMERICAS = new Set(["USHOU", "USNOR", "COCTG", "TRINIDAD", "RECIFE", "BRSSZ", "BRITZ", "ARBUE", "PANN"]);
const PACIFIC_BASIN = new Set(["PANS", "CNSHA", "SGSIN", "MALACCA", "AUPHE"]);

function crossesPanamaBarrier(a: string, b: string): boolean {
  const pair = new Set([a, b]);
  if (pair.has("PANN") && pair.has("PANS")) return false; // the canal itself
  return (
    (ATLANTIC_AMERICAS.has(a) && PACIFIC_BASIN.has(b)) ||
    (ATLANTIC_AMERICAS.has(b) && PACIFIC_BASIN.has(a))
  );
}

function crossesBarrier(a: string, b: string): boolean {
  return crossesSuezBarrier(a, b) || crossesPanamaBarrier(a, b);
}

function greatCircleNm(a: [number, number], b: [number, number]): number {
  const R = 3440.065;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLon = toRad(b[1] - a[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

type Adj = Map<string, { to: string; nm: number }[]>;

let cachedAdj: Adj | null = null;

function buildGraph(): Adj {
  if (cachedAdj) return cachedAdj;
  const adj: Adj = new Map();
  const names = Object.keys(NODES);
  const addEdge = (a: string, b: string, nm: number) => {
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(b)) adj.set(b, []);
    adj.get(a)!.push({ to: b, nm });
    adj.get(b)!.push({ to: a, nm });
  };
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      if (crossesBarrier(names[i], names[j])) continue;
      const nm = greatCircleNm(NODES[names[i]], NODES[names[j]]);
      if (nm <= AUTO_EDGE_MAX_NM) addEdge(names[i], names[j], nm);
    }
  }
  for (const [a, b, nm] of CANAL_EDGES) addEdge(a, b, nm);
  for (const [a, b] of EXCEPTION_EDGES) {
    if (NODES[a] && NODES[b] && !crossesBarrier(a, b)) addEdge(a, b, greatCircleNm(NODES[a], NODES[b]));
  }
  cachedAdj = adj;
  return adj;
}

export function routeBetween(from: string, to: string): RouteResult {
  const adj = buildGraph();
  if (!NODES[from] || !NODES[to]) {
    throw new Error(`unknown port code(s): ${!NODES[from] ? from : ""} ${!NODES[to] ? to : ""}`.trim());
  }
  // Dijkstra
  const dist = new Map<string, number>([[from, 0]]);
  const prev = new Map<string, string>();
  const done = new Set<string>();
  while (true) {
    let cur: string | null = null;
    let best = Infinity;
    for (const [n, d] of dist) {
      if (!done.has(n) && d < best) { best = d; cur = n; }
    }
    if (cur === null) break;
    if (cur === to) break;
    done.add(cur);
    for (const e of adj.get(cur) ?? []) {
      const nd = best + e.nm;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, cur);
      }
    }
  }
  if (!dist.has(to)) throw new Error(`no sea route found ${from} → ${to}`);

  const waypoints: string[] = [];
  for (let n: string | undefined = to; n; n = prev.get(n)) waypoints.unshift(n);
  const path = waypoints.map((w) => NODES[w]);
  const used = new Set(waypoints);

  return {
    distance_nm: Math.round(dist.get(to)!),
    waypoints,
    via_suez: used.has("SUEZN") && used.has("SUEZS"),
    via_panama: used.has("PANN") && used.has("PANS"),
    path_coords: path,
    distance_source: "routing-graph-v0 (replace: searoute → Netpas per SOW)",
  };
}

/** Interpolated sample points along the path for weather queries. */
export function samplePoints(path: [number, number][], n = 3): [number, number][] {
  if (path.length === 0) return [];
  if (path.length <= n) return path;
  const pts: [number, number][] = [];
  for (let i = 1; i <= n; i++) {
    const idx = Math.floor((path.length - 1) * (i / (n + 1)));
    const a = path[idx];
    const b = path[idx + 1] ?? a;
    pts.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  }
  return pts;
}
