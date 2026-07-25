/**
 * A* over the implicit water grid, with great-circle-to-target as the heuristic.
 *
 * Admissibility (hence optimality): every edge is priced at the great-circle
 * distance between two cell centres, so the cost of any path from a cell to the
 * target is a sum of great-circle hops, which by the spherical triangle
 * inequality is at least the direct great-circle distance. Canal gates are also
 * admissible: edge_nm = approach_a + canal_nm + approach_b, and each term is at
 * least the corresponding great-circle leg, so the sum dominates the direct
 * distance between the gate's two cells.
 *
 * Working memory is allocated once per graph and reused across queries via a
 * generation stamp, so a warm query does no large allocation and triggers no GC
 * churn — that is most of the p95 budget.
 */

import { DIRS, type GridSpec, BitMask } from "./grid";
import { EARTH_RADIUS_NM } from "./geodesy";
import type { RoutingGraph } from "./graph";

export interface SearchResult {
  /** Cell indices from origin to destination inclusive. */
  cells: number[];
  /** Gate index used to *enter* cells[i], or -1. Same length as `cells`. */
  gateInto: number[];
  /** Sum of edge weights, nm, pre-calibration. */
  nm: number;
  /** Nodes popped — a diagnostic for the performance budget, not a result. */
  expanded: number;
}

export interface SearchLimits {
  /** Gate indices (into graph.gates) that may be used. */
  allowedGates: Set<number>;
  /** Cells that may not be entered (avoid_zones). */
  blocked: BitMask | null;
}

/**
 * Binary min-heap over (f, h, cell), ordered by f then by h.
 *
 * The secondary key matters more than it looks. On a uniform grid an enormous
 * number of distinct paths share the same cost, so ties are the common case, not
 * the exception. Breaking them toward the goal drives the frontier forward
 * instead of letting it fan out sideways. It costs one comparison and cannot
 * affect optimality: tie order is free choice, and the search still only returns
 * when the destination is popped.
 */
class MinHeap {
  private keys: Float64Array;
  private tie: Float64Array;
  private vals: Int32Array;
  private size = 0;
  constructor(capacity: number) {
    this.keys = new Float64Array(capacity);
    this.tie = new Float64Array(capacity);
    this.vals = new Int32Array(capacity);
  }
  get length(): number {
    return this.size;
  }
  clear(): void {
    this.size = 0;
  }
  /** true when slot a sorts before slot b */
  private before(a: number, b: number): boolean {
    const ka = this.keys[a];
    const kb = this.keys[b];
    return ka < kb || (ka === kb && this.tie[a] < this.tie[b]);
  }
  private grow(): void {
    const keys = new Float64Array(this.keys.length * 2);
    const tie = new Float64Array(this.tie.length * 2);
    const vals = new Int32Array(this.vals.length * 2);
    keys.set(this.keys);
    tie.set(this.tie);
    vals.set(this.vals);
    this.keys = keys;
    this.tie = tie;
    this.vals = vals;
  }
  push(key: number, tie: number, val: number): void {
    if (this.size === this.keys.length) this.grow();
    let i = this.size++;
    this.keys[i] = key;
    this.tie[i] = tie;
    this.vals[i] = val;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.before(i, p)) break;
      this.swap(p, i);
      i = p;
    }
  }
  pop(): number {
    const top = this.vals[0];
    this.size--;
    if (this.size > 0) {
      this.keys[0] = this.keys[this.size];
      this.tie[0] = this.tie[this.size];
      this.vals[0] = this.vals[this.size];
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < this.size && this.before(l, m)) m = l;
        if (r < this.size && this.before(r, m)) m = r;
        if (m === i) break;
        this.swap(m, i);
        i = m;
      }
    }
    return top;
  }
  private swap(a: number, b: number): void {
    const k = this.keys[a];
    this.keys[a] = this.keys[b];
    this.keys[b] = k;
    const t = this.tie[a];
    this.tie[a] = this.tie[b];
    this.tie[b] = t;
    const v = this.vals[a];
    this.vals[a] = this.vals[b];
    this.vals[b] = v;
  }
}

/** Reusable per-graph scratch space. */
export class SearchState {
  readonly g: Float64Array;
  readonly parent: Int32Array;
  readonly gateInto: Int32Array;
  readonly stamp: Int32Array;
  readonly closed: Int32Array;
  readonly heap: MinHeap;
  private gen = 0;

  constructor(cellCount: number) {
    this.g = new Float64Array(cellCount);
    this.parent = new Int32Array(cellCount);
    this.gateInto = new Int32Array(cellCount);
    this.stamp = new Int32Array(cellCount);
    this.closed = new Int32Array(cellCount);
    this.heap = new MinHeap(1 << 16);
  }

  /** Bump the generation instead of clearing megabytes of scratch. */
  nextGen(): number {
    this.heap.clear();
    if (++this.gen === 0x7fffffff) {
      this.stamp.fill(0);
      this.closed.fill(0);
      this.gen = 1;
    }
    return this.gen;
  }
}

// Direction data flattened once for the hot loop.
const N_DIRS = DIRS.length;
const DX = Int32Array.from(DIRS, (d) => d.dx);
const DY = Int32Array.from(DIRS, (d) => d.dy);

export function search(
  graph: RoutingGraph,
  state: SearchState,
  origin: number,
  destination: number,
  limits: SearchLimits,
): SearchResult | null {
  const grid: GridSpec = graph.grid;
  const { nx, ny } = grid;
  const water = graph.water;
  const weights = graph.weights;
  const nDirs = N_DIRS;
  const { g, parent, gateInto, stamp, closed, heap } = state;
  const gen = state.nextGen();
  const blocked = limits.blocked;

  /**
   * Haversine to the destination, decomposed into per-row and per-column tables.
   *
   * The heuristic is evaluated on every pushed node, so it is the hottest
   * arithmetic in the module. Because the grid is a regular lat/lon lattice, the
   * haversine argument separates:
   *
   *   hav(u, dest) = havLat[iy] + cosProd[iy] · havLon[ix]
   *
   * Building the three tables costs ~2,900 trig calls once per query; after that
   * each evaluation is two loads, a multiply-add, a sqrt and an asin instead of
   * five trig calls. Exactly the same value, so admissibility is untouched.
   */
  const [dLat, dLon] = graph.center(destination);
  const DEG = Math.PI / 180;
  const dLatRad = dLat * DEG;
  const cosDest = Math.cos(dLatRad);
  const havLat = new Float64Array(ny);
  const cosProd = new Float64Array(ny);
  for (let iy = 0; iy < ny; iy++) {
    const latRad = (90 - (iy + 0.5) * grid.res) * DEG;
    const s = Math.sin((dLatRad - latRad) / 2);
    havLat[iy] = s * s;
    cosProd[iy] = Math.cos(latRad) * cosDest;
  }
  const havLon = new Float64Array(nx);
  for (let ix = 0; ix < nx; ix++) {
    const s = Math.sin(((dLon - (-180 + (ix + 0.5) * grid.res)) * DEG) / 2);
    havLon[ix] = s * s;
  }
  const TWO_R = 2 * EARTH_RADIUS_NM;
  const h = (iy: number, ix: number): number => {
    const hav = havLat[iy] + cosProd[iy] * havLon[ix];
    return TWO_R * Math.asin(hav < 1 ? Math.sqrt(hav) : 1);
  };

  g[origin] = 0;
  parent[origin] = -1;
  gateInto[origin] = -1;
  stamp[origin] = gen;
  {
    const oy = (origin / nx) | 0;
    const hOrigin = h(oy, origin - oy * nx);
    heap.push(hOrigin, hOrigin, origin);
  }

  let expanded = 0;

  while (heap.length > 0) {
    const cur = heap.pop();
    if (closed[cur] === gen) continue;
    closed[cur] = gen;
    expanded++;

    if (cur === destination) {
      const cells: number[] = [];
      const gates: number[] = [];
      for (let c = cur; c !== -1; c = parent[c]) {
        cells.push(c);
        gates.push(gateInto[c]);
      }
      cells.reverse();
      gates.reverse();
      return { cells, gateInto: gates, nm: g[cur], expanded };
    }

    const gCur = g[cur];
    const iy = (cur / nx) | 0;
    const ix = cur - iy * nx;
    const wRow = iy * nDirs;

    for (let d = 0; d < nDirs; d++) {
      const jy = iy + DY[d];
      if (jy < 0 || jy >= ny) continue;
      const jx = (((ix + DX[d]) % nx) + nx) % nx;
      const next = jy * nx + jx;
      if (!water.get(next)) continue;
      if (blocked !== null && blocked.get(next)) continue;
      if (closed[next] === gen) continue;

      // Corner-cut guard: every cell this step's segment passes through must be
      // water too, or the step is not offered. This is the structural half of
      // "routes cannot cross land" (spec §5.1).
      const req = DIRS[d].requires;
      let ok = true;
      for (let k = 0; k < req.length; k++) {
        const ry = iy + req[k][1];
        if (ry < 0 || ry >= ny) {
          ok = false;
          break;
        }
        const rx = (((ix + req[k][0]) % nx) + nx) % nx;
        const rc = ry * nx + rx;
        if (!water.get(rc) || (blocked !== null && blocked.get(rc))) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      const nd = gCur + weights[wRow + d];
      if (stamp[next] !== gen || nd < g[next]) {
        stamp[next] = gen;
        g[next] = nd;
        parent[next] = cur;
        gateInto[next] = -1;
        const hn = h(jy, jx);
        heap.push(nd + hn, hn, next);
      }
    }

    // Canal gates: the only edges that are not grid adjacency.
    const gateEdges = graph.gatesFrom(cur);
    if (gateEdges !== undefined) {
      for (let k = 0; k < gateEdges.length; k++) {
        const e = gateEdges[k];
        if (!limits.allowedGates.has(e.idx)) continue;
        const next = e.to;
        if (blocked !== null && blocked.get(next)) continue;
        if (closed[next] === gen) continue;
        const nd = gCur + e.nm;
        if (stamp[next] !== gen || nd < g[next]) {
          stamp[next] = gen;
          g[next] = nd;
          parent[next] = cur;
          gateInto[next] = e.idx;
          const ny2 = (next / nx) | 0;
          const hn = h(ny2, next - ny2 * nx);
          heap.push(nd + hn, hn, next);
        }
      }
    }
  }

  return null;
}
