/**
 * Runtime graph: decodes the artifact once and holds the derived lookups the
 * search needs. No I/O, no clock, no randomness (spec §5.3).
 *
 * The graph is *implicit*: adjacency is never materialised. A neighbour is
 * computed from the cell index and the direction table, and its legality is a
 * bit test against the water mask. That is what keeps the artifact at a few
 * hundred KB instead of a few MB of node/edge lists, and it removes the need for
 * the spec's B4 contraction step entirely — see ARCHITECTURE.md.
 */

import { BitMask, base64ToBytes, buildWeightTable, centerOf, makeGrid, nearestCell, type GridSpec } from "./grid";
import type { LatLon } from "./geodesy";
import type { Bbox, Gate, PortSnap, RoutingArtifact, Zone } from "./types";

export interface GateEdge {
  gate: Gate;
  /** Index into RoutingGraph.gates. */
  idx: number;
  to: number;
  nm: number;
}

export class RoutingGraph {
  readonly version: string;
  readonly grid: GridSpec;
  /** 1 = navigable water. Only the ocean component is baked, so every set bit is reachable. */
  readonly water: BitMask;
  readonly coastal: BitMask;
  /** ny × 16 great-circle edge weights, so the hot loop does no trigonometry. */
  readonly weights: Float64Array;
  readonly gates: Gate[];
  readonly zones: Zone[];
  readonly ports: Map<string, PortSnap>;
  readonly artifact: RoutingArtifact;
  /** cell → gate edges leaving it. */
  private readonly gateAdj: Map<number, GateEdge[]>;
  private readonly straitZones: Zone[];

  constructor(artifact: RoutingArtifact) {
    this.artifact = artifact;
    this.version = artifact.version;
    this.grid = makeGrid(artifact.grid.res);
    if (this.grid.nx !== artifact.grid.nx || this.grid.ny !== artifact.grid.ny) {
      throw new Error(`artifact grid mismatch: ${artifact.grid.nx}×${artifact.grid.ny}`);
    }
    const n = this.grid.nx * this.grid.ny;
    this.water = new BitMask(n, base64ToBytes(artifact.water_b64));
    this.coastal = new BitMask(n, base64ToBytes(artifact.coastal_b64));
    this.weights = buildWeightTable(this.grid);
    this.gates = artifact.gates.filter((g) => !g.disabled_reason);
    this.zones = artifact.zones;
    this.straitZones = artifact.zones.filter((z) => z.kind === "strait" || z.kind === "cape");
    this.ports = new Map(artifact.ports.map((p) => [p.code, p]));

    this.gateAdj = new Map();
    this.gates.forEach((gate, idx) => {
      const push = (from: number, to: number) => {
        const list = this.gateAdj.get(from);
        const edge: GateEdge = { gate, idx, to, nm: gate.edge_nm };
        if (list) list.push(edge);
        else this.gateAdj.set(from, [edge]);
      };
      push(gate.cell_a, gate.cell_b);
      push(gate.cell_b, gate.cell_a);
    });
  }

  get cellCount(): number {
    return this.grid.nx * this.grid.ny;
  }

  isWater(cell: number): boolean {
    return this.water.get(cell);
  }

  center(cell: number): LatLon {
    return centerOf(this.grid, cell);
  }

  gatesFrom(cell: number): GateEdge[] | undefined {
    return this.gateAdj.get(cell);
  }

  /**
   * Nearest navigable cell to a position, by expanding rings. Because only the
   * ocean component is baked, "nearest water" is automatically "nearest
   * *reachable* water" — a port cannot snap into a lake.
   */
  snap(lat: number, lon: number, maxRings = 40): { cell: number; nm: number } | null {
    return nearestCell(this.grid, (cell) => this.water.get(cell), lat, lon, maxRings);
  }

  /** Zone ids (strait/cape only) containing a cell — the `via[]` vocabulary. */
  straitsAt(cell: number): string[] {
    const [lat, lon] = centerOf(this.grid, cell);
    const out: string[] = [];
    for (const z of this.straitZones) if (inZone(z, lat, lon)) out.push(z.id);
    return out;
  }

  /** All zone ids containing a point — used for zone_miles. */
  zonesAtPoint(lat: number, lon: number): string[] {
    const out: string[] = [];
    for (const z of this.zones) if (inZone(z, lat, lon)) out.push(z.id);
    return out;
  }

  /**
   * Cells to treat as impassable for an `avoid_zones` query. Built by walking
   * only the named zones' boxes, so cost is proportional to the excluded area
   * rather than to the globe.
   */
  blockedCells(zoneIds: string[]): BitMask | null {
    const wanted = this.zones.filter((z) => zoneIds.includes(z.id));
    if (wanted.length === 0) return null;
    const g = this.grid;
    const blocked = new BitMask(this.cellCount);
    for (const z of wanted) {
      for (const b of z.boxes) {
        const iyA = Math.max(0, Math.floor((90 - b.lat_max) / g.res));
        const iyB = Math.min(g.ny - 1, Math.floor((90 - b.lat_min) / g.res));
        const spanLon = normalizedSpan(b.lon_min, b.lon_max);
        const ixA = Math.floor((b.lon_min + 180) / g.res);
        const steps = Math.ceil(spanLon / g.res) + 1;
        for (let iy = iyA; iy <= iyB; iy++) {
          for (let k = 0; k <= steps; k++) {
            const ix = (((ixA + k) % g.nx) + g.nx) % g.nx;
            blocked.set(iy * g.nx + ix, true);
          }
        }
      }
    }
    return blocked;
  }

  /** Zone ids that are not defined in the artifact — caller decides how loud to be. */
  unknownZones(zoneIds: string[]): string[] {
    const known = new Set(this.zones.map((z) => z.id));
    return zoneIds.filter((z) => !known.has(z));
  }
}

/** Longitudinal width of a box, honouring an antimeridian-crossing definition. */
function normalizedSpan(lonMin: number, lonMax: number): number {
  return lonMax >= lonMin ? lonMax - lonMin : lonMax + 360 - lonMin;
}

export function inBbox(b: Bbox, lat: number, lon: number): boolean {
  if (lat < b.lat_min || lat > b.lat_max) return false;
  if (b.lon_max >= b.lon_min) return lon >= b.lon_min && lon <= b.lon_max;
  // box crosses the antimeridian
  return lon >= b.lon_min || lon <= b.lon_max;
}

export function inZone(z: Zone, lat: number, lon: number): boolean {
  for (const b of z.boxes) if (inBbox(b, lat, lon)) return true;
  return false;
}
