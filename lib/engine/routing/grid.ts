/**
 * Equirectangular water-cell grid: index math, the 16-neighbourhood with
 * corner-cut guards, and bit-mask packing.
 *
 * The central invariant of the whole engine lives here (spec §5.1): an edge
 * exists only between adjacent *water* cells, and a diagonal/knight step is
 * only offered when every cell its segment passes through is also water. There
 * is no representation for "shortcut across France" — the v0 failure mode is
 * inexpressible rather than merely guarded.
 */

import { EARTH_RADIUS_NM, greatCircleNm, type LatLon } from "./geodesy";

export interface GridSpec {
  /** Cell size in degrees (square in lat/lon, not in km — see note below). */
  res: number;
  /** Cells per row (360 / res). Longitude wraps at ±180°. */
  nx: number;
  /** Rows (180 / res). Row 0 is the northernmost; latitude does not wrap. */
  ny: number;
}

/**
 * NOTE ON "LAT-SCALED": the spec sketch calls for a lat-scaled grid. We use a
 * uniform lat/lon grid instead and carry the distortion in the *edge weights*
 * (every edge is priced by true great-circle nm, precomputed per row). The
 * geometry is therefore correct at all latitudes; the only cost of uniformity
 * is redundant cells near the poles, which are open ocean or Antarctic land and
 * never on a commercial dry-bulk path. This keeps index math to two integer ops
 * and keeps the mask a flat bitset.
 */
export function makeGrid(res: number): GridSpec {
  const nx = Math.round(360 / res);
  const ny = Math.round(180 / res);
  if (Math.abs(nx * res - 360) > 1e-9 || Math.abs(ny * res - 180) > 1e-9) {
    throw new Error(`grid resolution ${res}° does not divide the globe evenly`);
  }
  return { res, nx, ny };
}

export const cellCount = (g: GridSpec): number => g.nx * g.ny;

export const ixOf = (g: GridSpec, idx: number): number => idx % g.nx;
export const iyOf = (g: GridSpec, idx: number): number => (idx / g.nx) | 0;
export const idxOf = (g: GridSpec, ix: number, iy: number): number => iy * g.nx + ix;

/** Centre latitude of row iy. */
export const rowLat = (g: GridSpec, iy: number): number => 90 - (iy + 0.5) * g.res;
/** Centre longitude of column ix. */
export const colLon = (g: GridSpec, ix: number): number => -180 + (ix + 0.5) * g.res;

export function centerOf(g: GridSpec, idx: number): LatLon {
  return [rowLat(g, iyOf(g, idx)), colLon(g, ixOf(g, idx))];
}

/** Cell containing (lat, lon). Latitude clamps at the poles; longitude wraps. */
export function cellAt(g: GridSpec, lat: number, lon: number): number {
  let iy = Math.floor((90 - lat) / g.res);
  if (iy < 0) iy = 0;
  if (iy >= g.ny) iy = g.ny - 1;
  let ix = Math.floor((lon + 180) / g.res);
  ix = ((ix % g.nx) + g.nx) % g.nx;
  return idxOf(g, ix, iy);
}

/**
 * The 16 movement directions, each with the cells its segment passes through.
 * A step is legal only if the target *and* every listed intermediate is water.
 * 16 directions (not 8) halve grid-quantisation zigzag error; the intermediates
 * are what stop a diagonal from slicing through a one-cell land pinch.
 */
export interface Dir {
  dx: number;
  dy: number;
  /** [dx, dy] offsets that must also be water for this step to be offered. */
  requires: [number, number][];
}

export const DIRS: readonly Dir[] = [
  // orthogonal — nothing to clear
  { dx: 1, dy: 0, requires: [] },
  { dx: -1, dy: 0, requires: [] },
  { dx: 0, dy: 1, requires: [] },
  { dx: 0, dy: -1, requires: [] },
  // diagonal — both orthogonal shoulders must be water (no corner cutting)
  { dx: 1, dy: 1, requires: [[1, 0], [0, 1]] },
  { dx: 1, dy: -1, requires: [[1, 0], [0, -1]] },
  { dx: -1, dy: 1, requires: [[-1, 0], [0, 1]] },
  { dx: -1, dy: -1, requires: [[-1, 0], [0, -1]] },
  // knight moves — the two cells the segment actually traverses
  { dx: 2, dy: 1, requires: [[1, 0], [1, 1]] },
  { dx: 2, dy: -1, requires: [[1, 0], [1, -1]] },
  { dx: -2, dy: 1, requires: [[-1, 0], [-1, 1]] },
  { dx: -2, dy: -1, requires: [[-1, 0], [-1, -1]] },
  { dx: 1, dy: 2, requires: [[0, 1], [1, 1]] },
  { dx: 1, dy: -2, requires: [[0, -1], [1, -1]] },
  { dx: -1, dy: 2, requires: [[0, 1], [-1, 1]] },
  { dx: -1, dy: -2, requires: [[0, -1], [-1, -1]] },
];

/**
 * Nearest cell satisfying `ok`, searched by expanding rings. Shared by the
 * bakery (snapping declared port positions) and the runtime (snapping ad-hoc
 * coordinates) so the two can never disagree about where a port is.
 *
 * Ring order is not distance order: near the poles a cell several rings further
 * east can be closer in nm than one ring north. The scan therefore stops only
 * when ring r+1's *lower-bound* distance — the east-west great circle to a
 * same-latitude cell, minus one row of slack for the poleward-cosine effect —
 * can no longer beat the best hit. At low latitudes this stops about two rings
 * past the hit (as before); near the poles it correctly keeps scanning.
 */
export function nearestCell(
  g: GridSpec,
  ok: (cell: number) => boolean,
  lat: number,
  lon: number,
  maxRings = 40,
): { cell: number; nm: number } | null {
  const start = cellAt(g, lat, lon);
  if (ok(start)) return { cell: start, nm: greatCircleNm([lat, lon], centerOf(g, start)) };
  const iy0 = iyOf(g, start);
  const ix0 = ixOf(g, start);
  const DEG = Math.PI / 180;
  const cosLat = Math.cos(lat * DEG);
  /** Lower bound on the distance to any cell in ring r (same-latitude east/west cell). */
  const ringFloorNm = (r: number) =>
    2 * EARTH_RADIUS_NM * Math.asin(Math.min(1, cosLat * Math.sin((r * g.res * DEG) / 2)));
  const rowSlackNm = g.res * 60; // one row of latitude; covers the poleward-row effect
  let bestCell = -1;
  let bestNm = Infinity;
  for (let r = 1; r <= maxRings; r++) {
    for (let dy = -r; dy <= r; dy++) {
      const iy = iy0 + dy;
      if (iy < 0 || iy >= g.ny) continue;
      const onEdgeRow = Math.abs(dy) === r;
      for (let dx = -r; dx <= r; dx++) {
        if (!onEdgeRow && Math.abs(dx) !== r) continue; // ring perimeter only
        const ix = (((ix0 + dx) % g.nx) + g.nx) % g.nx;
        const cell = idxOf(g, ix, iy);
        if (!ok(cell)) continue;
        const nm = greatCircleNm([lat, lon], centerOf(g, cell));
        if (nm < bestNm) {
          bestCell = cell;
          bestNm = nm;
        }
      }
    }
    if (bestCell >= 0 && ringFloorNm(r + 1) - rowSlackNm >= bestNm) break;
  }
  return bestCell >= 0 ? { cell: bestCell, nm: bestNm } : null;
}

/**
 * Edge weight depends only on the row and the direction (longitude spacing is
 * uniform), so the whole edge-weight function collapses to a ny×16 table.
 * This is what keeps the hot A* loop free of trigonometry.
 */
export function buildWeightTable(g: GridSpec): Float64Array {
  const t = new Float64Array(g.ny * DIRS.length);
  for (let iy = 0; iy < g.ny; iy++) {
    const lat = rowLat(g, iy);
    for (let d = 0; d < DIRS.length; d++) {
      const { dx, dy } = DIRS[d];
      const iy2 = iy + dy;
      if (iy2 < 0 || iy2 >= g.ny) {
        t[iy * DIRS.length + d] = Infinity; // steps off the pole are not offered
        continue;
      }
      t[iy * DIRS.length + d] = greatCircleNm([lat, 0], [rowLat(g, iy2), dx * g.res]);
    }
  }
  return t;
}

// ---------------------------------------------------------------------------
// Bit mask
// ---------------------------------------------------------------------------

export class BitMask {
  readonly bytes: Uint8Array;
  readonly length: number;
  constructor(length: number, bytes?: Uint8Array) {
    this.length = length;
    this.bytes = bytes ?? new Uint8Array((length + 7) >> 3);
  }
  get(i: number): boolean {
    return (this.bytes[i >> 3] & (1 << (i & 7))) !== 0;
  }
  set(i: number, v: boolean): void {
    const b = i >> 3;
    const m = 1 << (i & 7);
    if (v) this.bytes[b] |= m;
    else this.bytes[b] &= ~m;
  }
  count(): number {
    let n = 0;
    for (let i = 0; i < this.bytes.length; i++) {
      let v = this.bytes[i];
      while (v) {
        v &= v - 1;
        n++;
      }
    }
    return n;
  }
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Portable base64 (no Buffer/atob dependency — runs on node and edge alike). */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const n = bytes.length;
  for (let i = 0; i < n; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < n ? bytes[i + 1] : 0;
    const b2 = i + 2 < n ? bytes[i + 2] : 0;
    out += B64[b0 >> 2];
    out += B64[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < n ? B64[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < n ? B64[b2 & 63] : "=";
  }
  return out;
}

const B64_INV = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  return t;
})();

export function base64ToBytes(s: string): Uint8Array {
  let len = s.length;
  while (len > 0 && s.charCodeAt(len - 1) === 61 /* = */) len--;
  const out = new Uint8Array((len * 3) >> 2);
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < len; i++) {
    const v = B64_INV[s.charCodeAt(i)];
    if (v < 0) throw new Error(`invalid base64 at ${i}`);
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}
