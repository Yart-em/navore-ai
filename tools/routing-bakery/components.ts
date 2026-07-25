/**
 * B2 — connected components of the water grid.
 *
 * Why this matters more than it looks: a port that snaps to the Caspian, a Great
 * Lake, or a raster-severed bay would be *unreachable*, and an engine that
 * silently returns a huge detour instead is exactly the class of bug this module
 * exists to kill. Components let the bakery (a) restrict port snapping to the
 * navigable ocean and (b) prove that every named sea a golden route touches is
 * actually joined to it — by raster or by a declared gate.
 *
 * Connectivity is 4-connected by construction: a diagonal or knight step is only
 * legal when its shoulder cells are water, so it always has an orthogonal
 * equivalent and can never join two otherwise-separate bodies of water.
 */

import { BitMask, type GridSpec } from "@/lib/engine/routing/grid";

export interface Components {
  /** Component id per cell; -1 for land. */
  label: Int32Array;
  /** Cell count per component id. */
  sizes: number[];
  /** Component id with the most cells — the world ocean. */
  oceanId: number;
}

export function labelComponents(g: GridSpec, water: BitMask): Components {
  const n = g.nx * g.ny;
  const label = new Int32Array(n).fill(-1);
  const sizes: number[] = [];
  const queue = new Int32Array(n);

  for (let seed = 0; seed < n; seed++) {
    if (!water.get(seed) || label[seed] !== -1) continue;
    const id = sizes.length;
    let head = 0;
    let tail = 0;
    queue[tail++] = seed;
    label[seed] = id;
    let count = 0;
    while (head < tail) {
      const cur = queue[head++];
      count++;
      const iy = (cur / g.nx) | 0;
      const ix = cur - iy * g.nx;
      // west / east with longitude wrap
      const west = iy * g.nx + (ix === 0 ? g.nx - 1 : ix - 1);
      const east = iy * g.nx + (ix === g.nx - 1 ? 0 : ix + 1);
      if (water.get(west) && label[west] === -1) { label[west] = id; queue[tail++] = west; }
      if (water.get(east) && label[east] === -1) { label[east] = id; queue[tail++] = east; }
      if (iy > 0) {
        const north = cur - g.nx;
        if (water.get(north) && label[north] === -1) { label[north] = id; queue[tail++] = north; }
      }
      if (iy < g.ny - 1) {
        const south = cur + g.nx;
        if (water.get(south) && label[south] === -1) { label[south] = id; queue[tail++] = south; }
      }
    }
    sizes.push(count);
  }

  let oceanId = 0;
  for (let i = 1; i < sizes.length; i++) if (sizes[i] > sizes[oceanId]) oceanId = i;
  return { label, sizes, oceanId };
}

/**
 * Union-find over component ids, used to fold in gate edges: after gates are
 * applied, "reachable" means same *merged* component, which is what port
 * snapping and the connectivity report must both test against.
 */
export class UnionFind {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(a: number): number {
    let r = a;
    while (this.parent[r] !== r) r = this.parent[r];
    while (this.parent[a] !== r) {
      const next = this.parent[a];
      this.parent[a] = r;
      a = next;
    }
    return r;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
  connected(a: number, b: number): boolean {
    return this.find(a) === this.find(b);
  }
}
