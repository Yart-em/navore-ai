/**
 * B1 — land mask. Rasterizes coastline polygons to a global water bitset.
 *
 * Method: edge-bucketed scanline with the standard even-odd ray-casting rule.
 * For every grid row we collect the longitudes at which polygon edges cross
 * that row's centre latitude, sort them, and fill land between alternating
 * pairs. Cost is O(vertices + crossings) rather than O(cells × rings), which is
 * what makes a 1:10m coastline against a million cells a seconds-long job.
 *
 * A cell is water iff its centre is not inside any land ring (spec §3 B1).
 */

import { BitMask, colLon, rowLat, type GridSpec } from "@/lib/engine/routing/grid";

type Ring = number[][]; // [[lon, lat], ...]

export interface RasterStats {
  rings: number;
  vertices: number;
  crossings: number;
  /** Rows whose crossing count was odd — always a geometry defect. Must be 0. */
  oddRows: number;
  landCells: number;
  waterCells: number;
}

/** Pull every exterior *and* interior ring out of a GeoJSON FeatureCollection. */
export function collectRings(geojson: unknown): Ring[] {
  const rings: Ring[] = [];
  const pushPolygon = (coords: Ring[]) => {
    for (const r of coords) if (r.length >= 4) rings.push(r);
  };
  const fc = geojson as { features?: { geometry?: { type: string; coordinates: unknown } }[] };
  for (const f of fc.features ?? []) {
    const g = f.geometry;
    if (!g) continue;
    if (g.type === "Polygon") pushPolygon(g.coordinates as Ring[]);
    else if (g.type === "MultiPolygon") for (const p of g.coordinates as Ring[][]) pushPolygon(p);
  }
  return rings;
}

/**
 * Split an edge that crosses the antimeridian into two in-range edges.
 *
 * Natural Earth ships polygons pre-split at ±180°, so this never fires on the
 * current source — it is a guard for the day the coastline input changes. An
 * unsplit edge spanning 350° of longitude would otherwise emit a crossing at a
 * spurious longitude and quietly tear the land mask along the dateline.
 */
function splitAtAntimeridian(a: number[], b: number[]): [number[], number[]][] {
  const dLon = b[0] - a[0];
  if (Math.abs(dLon) <= 180) return [[a, b]];
  // Bring b into a's neighbourhood so the edge spans < 180°, then cut at ±180.
  const bLonNear = dLon > 180 ? b[0] - 360 : b[0] + 360;
  const meridian = a[0] > bLonNear ? -180 : 180;
  const t = (meridian - a[0]) / (bLonNear - a[0]);
  const latX = a[1] + t * (b[1] - a[1]);
  return [
    [a, [meridian, latX]],
    [[-meridian, latX], b],
  ];
}

/**
 * Rasterize rings into a land bitset.
 *
 * Interior rings (lakes) fall out for free: even-odd parity flips twice, so a
 * lake inside a continent is water again — which is what we want, since the
 * component pass then isolates it from the ocean and no port can snap to it.
 */
export function rasterizeLand(g: GridSpec, ringSets: Ring[][]): { land: BitMask; stats: RasterStats } {
  const nCells = g.nx * g.ny;
  const land = new BitMask(nCells);
  const crossings: number[][] = Array.from({ length: g.ny }, () => []);

  let nRings = 0;
  let nVerts = 0;

  for (const rings of ringSets) {
    for (const ring of rings) {
      nRings++;
      nVerts += ring.length;
      const n = ring.length;
      for (let i = 0; i < n; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % n]; // closes the ring even if the source did not
        for (const [p, q] of splitAtAntimeridian(a, b)) {
          const lat0 = p[1];
          const lat1 = q[1];
          if (lat0 === lat1) continue; // horizontal edge crosses no scanline
          const lo = Math.min(lat0, lat1);
          const hi = Math.max(lat0, lat1);

          // Candidate rows, widened by one and then predicate-checked, so we never
          // depend on floating-point luck at a row boundary.
          let iyStart = Math.floor((90 - hi) / g.res - 0.5) - 1;
          let iyEnd = Math.floor((90 - lo) / g.res - 0.5) + 1;
          if (iyStart < 0) iyStart = 0;
          if (iyEnd > g.ny - 1) iyEnd = g.ny - 1;

          const lon0 = p[0];
          const lon1 = q[0];
          for (let iy = iyStart; iy <= iyEnd; iy++) {
            const latC = rowLat(g, iy);
            // even-odd ray cast: count this edge iff it straddles the scanline
            if (lat0 > latC === lat1 > latC) continue;
            crossings[iy].push(lon0 + ((latC - lat0) * (lon1 - lon0)) / (lat1 - lat0));
          }
        }
      }
    }
  }

  let nCross = 0;
  let oddRows = 0;
  for (let iy = 0; iy < g.ny; iy++) {
    const xs = crossings[iy];
    nCross += xs.length;
    if (xs.length === 0) continue;
    if (xs.length % 2 !== 0) oddRows++;
    xs.sort((p, q) => p - q);
    const rowBase = iy * g.nx;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const xa = xs[k];
      const xb = xs[k + 1];
      // cells whose centre longitude lies strictly inside (xa, xb)
      let ixLo = Math.floor((xa + 180) / g.res - 0.5) - 1;
      let ixHi = Math.floor((xb + 180) / g.res - 0.5) + 1;
      if (ixLo < 0) ixLo = 0;
      if (ixHi > g.nx - 1) ixHi = g.nx - 1;
      for (let ix = ixLo; ix <= ixHi; ix++) {
        const lonC = colLon(g, ix);
        if (lonC > xa && lonC < xb) land.set(rowBase + ix, true);
      }
    }
  }

  const landCells = land.count();
  return {
    land,
    stats: {
      rings: nRings,
      vertices: nVerts,
      crossings: nCross,
      oddRows,
      landCells,
      waterCells: nCells - landCells,
    },
  };
}

/**
 * Water cells within `radius` cells of land, used only to classify legs as
 * coastal vs open-ocean for calibration (spec §3 B5). Never a navigability
 * restriction — bulk carriers hug coasts, and v1 does not model shallows.
 */
export function markCoastal(g: GridSpec, land: BitMask, radius: number): BitMask {
  const coastal = new BitMask(g.nx * g.ny);
  for (let iy = 0; iy < g.ny; iy++) {
    for (let ix = 0; ix < g.nx; ix++) {
      const idx = iy * g.nx + ix;
      if (land.get(idx)) continue;
      let near = false;
      for (let dy = -radius; dy <= radius && !near; dy++) {
        const jy = iy + dy;
        if (jy < 0 || jy >= g.ny) continue;
        for (let dx = -radius; dx <= radius; dx++) {
          const jx = (((ix + dx) % g.nx) + g.nx) % g.nx;
          if (land.get(jy * g.nx + jx)) {
            near = true;
            break;
          }
        }
      }
      if (near) coastal.set(idx, true);
    }
  }
  return coastal;
}
