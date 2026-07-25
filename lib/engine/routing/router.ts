/**
 * Public routing surface (spec §4). Pure, in-process, deterministic.
 */

import { greatCircleNm, polylineNm, type LatLon } from "./geodesy";
import { MAX_SNAP_NM, RoutingGraph } from "./graph";
import { SearchState, search, type SearchLimits, type SearchResult } from "./astar";
import { NoRouteError, UnknownPortError, UnroutableOriginError } from "./errors";
import type { Gate, RouteOptions, RouteResult, RoutingArtifact } from "./types";

/** A port code, or an explicit position for a place the artifact does not know. */
export type PortRef = string | { lat: number; lon: number; code?: string };

/**
 * route() plus the internals verification and calibration need: the cell path,
 * which steps were gate edges, and the leg-class split the calibration is fitted
 * against. Kept off RouteResult so the public shape stays exactly the spec's.
 */
export interface ExplainedRoute {
  result: RouteResult;
  cells: number[];
  gateInto: number[];
  /** Raw nm by leg class. Gate legs are true transit figures and never scaled. */
  legs: { coastalNm: number; openNm: number; gateNm: number };
  /** Nodes the search popped — a performance diagnostic. */
  expanded: number;
}

interface Endpoint {
  label: string;
  cell: number;
  /** Declared position, for the polyline's first/last point. */
  pos: LatLon;
  approach_nm: number;
}

export class Router {
  readonly graph: RoutingGraph;
  private readonly state: SearchState;
  private readonly cache = new Map<string, RouteResult>();

  constructor(artifact: RoutingArtifact) {
    this.graph = new RoutingGraph(artifact);
    this.state = new SearchState(this.graph.cellCount);
  }

  get version(): string {
    return this.graph.version;
  }

  /** Clear the memoisation table (only useful in tests and benchmarks). */
  clearCache(): void {
    this.cache.clear();
  }

  route(from: PortRef, to: PortRef, opts: RouteOptions = {}): RouteResult {
    const key = cacheKey(from, to, opts);
    const hit = this.cache.get(key);
    if (hit) return hit;
    const result = this.computeRoute(from, to, opts);
    this.cache.set(key, result);
    return result;
  }

  /**
   * Same computation, but also returns the raw cell path. Verification needs the
   * actual path the search took — reconstructing cells from the polyline cannot
   * distinguish a grid step from a port approach or a canal, and would flag both
   * as illegal.
   */
  explain(from: PortRef, to: PortRef, opts: RouteOptions = {}): ExplainedRoute {
    return this.computeRoute(from, to, opts, true);
  }

  /**
   * Zones excluded for this query: everything in avoid_zones, plus every
   * default_blocked zone the caller did not explicitly allow.
   */
  private effectiveBlockedZones(opts: RouteOptions): string[] {
    const allowed = new Set(opts.allow_zones ?? []);
    const ids = new Set(opts.avoid_zones ?? []);
    for (const z of this.graph.zones) {
      if (z.default_blocked && !allowed.has(z.id)) ids.add(z.id);
    }
    return [...ids];
  }

  private resolve(ref: PortRef, which: string): Endpoint {
    if (typeof ref === "string") {
      const port = this.graph.ports.get(ref);
      if (!port) throw new UnknownPortError(ref, this.version);
      return { label: ref, cell: port.cell, pos: [port.lat, port.lon], approach_nm: port.snap_nm };
    }
    const snapped = this.graph.snap(ref.lat, ref.lon);
    if (!snapped) throw new UnroutableOriginError(which, ref.lat, ref.lon, this.version);
    if (snapped.nm > MAX_SNAP_NM) {
      // An inland point must fail loud (spec §5.5). Snapping it to distant water
      // would return a confidently wrong distance with a phantom overland leg.
      throw new UnroutableOriginError(which, ref.lat, ref.lon, this.version, snapped.nm, MAX_SNAP_NM);
    }
    return {
      label: ref.code ?? `${ref.lat.toFixed(3)},${ref.lon.toFixed(3)}`,
      cell: snapped.cell,
      pos: [ref.lat, ref.lon],
      approach_nm: snapped.nm,
    };
  }

  /**
   * Which gates this query may use. Two independent filters:
   *   1. explicit avoid_canals
   *   2. dimensional fit — and, when the caller declared nothing, the gate's
   *      default_open, so restricted inland routes stay shut rather than
   *      silently carrying a vessel that could never transit them.
   */
  private allowedGates(opts: RouteOptions): { set: Set<number>; excluded: string[] } {
    const avoided = new Set<string>(opts.avoid_canals ?? []);
    const declaredDims =
      opts.max_draft_m !== undefined || opts.max_beam_m !== undefined || opts.max_loa_m !== undefined;
    const set = new Set<number>();
    const excluded: string[] = [];

    this.graph.gates.forEach((gate, idx) => {
      if (avoided.has(gate.id)) {
        excluded.push(`${gate.id} (avoid_canals)`);
        return;
      }
      if (!fits(gate, opts)) {
        excluded.push(`${gate.id} (vessel exceeds gate limits)`);
        return;
      }
      if (!declaredDims && !gate.default_open) {
        excluded.push(`${gate.id} (restricted gate, no vessel dimensions declared)`);
        return;
      }
      set.add(idx);
    });
    return { set, excluded };
  }

  private computeRoute(from: PortRef, to: PortRef, opts: RouteOptions, withCells: true): ExplainedRoute;
  private computeRoute(from: PortRef, to: PortRef, opts: RouteOptions): RouteResult;
  private computeRoute(from: PortRef, to: PortRef, opts: RouteOptions, withCells = false): unknown {
    const origin = this.resolve(from, "origin");
    const destination = this.resolve(to, "destination");
    const { set: allowedGates, excluded } = this.allowedGates(opts);

    const avoidZones = this.effectiveBlockedZones(opts);
    const unknown = this.graph.unknownZones([...(opts.avoid_zones ?? []), ...(opts.allow_zones ?? [])]);
    if (unknown.length) {
      throw new NoRouteError(
        origin.label,
        destination.label,
        [`unknown avoid_zones: ${unknown.join(", ")}`],
        this.version,
      );
    }
    const blocked = avoidZones.length ? this.graph.blockedCells(avoidZones) : null;
    if (blocked && (blocked.get(origin.cell) || blocked.get(destination.cell))) {
      throw new NoRouteError(
        origin.label,
        destination.label,
        [...avoidZones.map((z) => `zone ${z} contains an endpoint`), ...excluded],
        this.version,
      );
    }

    const limits: SearchLimits = { allowedGates, blocked };
    const found = origin.cell === destination.cell
      ? ({ cells: [origin.cell], gateInto: [-1], nm: 0, expanded: 0 } satisfies SearchResult)
      : search(this.graph, this.state, origin.cell, destination.cell, limits);
    if (!found) {
      throw new NoRouteError(origin.label, destination.label, [...avoidZones, ...excluded], this.version);
    }

    const assembled = this.assemble(origin, destination, found);
    const cal = this.graph.artifact.calibration;
    const distance_nm_raw = assembled.rawNm;
    const distance_nm =
      cal.global * (cal.coastal * assembled.coastalNm + cal.open_ocean * assembled.openNm) + assembled.gateNm;

    const result: RouteResult = {
      distance_nm: round1(distance_nm),
      distance_nm_raw: round1(distance_nm_raw),
      polyline: assembled.polyline,
      via: assembled.via,
      zone_miles: assembled.zoneMiles,
      graph_version: this.version,
      distance_source: "navore-routing/v1",
    };

    if (opts.with_alternatives) {
      const alts: { avoid: string; distance_nm: number }[] = [];
      for (const gateId of assembled.gatesUsed) {
        try {
          const alt = this.computeRoute(from, to, {
            ...opts,
            with_alternatives: false,
            avoid_canals: [...(opts.avoid_canals ?? []), gateId as never],
          });
          alts.push({ avoid: gateId, distance_nm: alt.distance_nm });
        } catch {
          // No alternative exists without that gate — omit rather than invent one.
        }
      }
      if (alts.length) result.alternatives = alts;
    }

    return withCells
      ? {
          result,
          cells: found.cells,
          gateInto: found.gateInto,
          legs: { coastalNm: assembled.coastalNm, openNm: assembled.openNm, gateNm: assembled.gateNm },
          expanded: found.expanded,
        }
      : result;
  }

  /** Turn a cell path into a polyline, via[], zone mileage and leg-class split. */
  private assemble(origin: Endpoint, destination: Endpoint, found: SearchResult) {
    // Identical endpoints: the voyage is zero miles by definition. The old code
    // still charged both port approaches, returning Rotterdam→Rotterdam as
    // 18.9 nm of phantom distance.
    if (origin.pos[0] === destination.pos[0] && origin.pos[1] === destination.pos[1]) {
      return {
        polyline: [origin.pos] as LatLon[],
        via: [] as string[],
        zoneMiles: {} as Record<string, number>,
        gatesUsed: [] as string[],
        coastalNm: 0,
        openNm: 0,
        gateNm: 0,
        rawNm: 0,
      };
    }

    const g = this.graph;
    const polyline: LatLon[] = [origin.pos];
    const via: string[] = [];
    const zoneMiles: Record<string, number> = {};
    const gatesUsed: string[] = [];
    let coastalNm = 0;
    let openNm = 0;
    let gateNm = 0;

    const pushVia = (tag: string) => {
      if (!via.includes(tag)) via.push(tag);
    };
    const addZoneMiles = (mid: LatLon, nm: number) => {
      for (const z of g.zonesAtPoint(mid[0], mid[1])) zoneMiles[z] = (zoneMiles[z] ?? 0) + nm;
    };

    // straits tagged at the origin cell itself
    for (const tag of g.straitsAt(found.cells[0])) pushVia(tag);

    for (let i = 1; i < found.cells.length; i++) {
      const prev = found.cells[i - 1];
      const cur = found.cells[i];
      const gateIdx = found.gateInto[i];
      const a = g.center(prev);
      const b = g.center(cur);

      if (gateIdx >= 0) {
        const gate: Gate = g.gates[gateIdx];
        // orient the canal's own geometry along the direction of travel
        const aFirst = greatCircleNm(a, gate.terminus_a) <= greatCircleNm(a, gate.terminus_b);
        const t1 = aFirst ? gate.terminus_a : gate.terminus_b;
        const t2 = aFirst ? gate.terminus_b : gate.terminus_a;
        polyline.push(t1, t2, b);
        gateNm += gate.edge_nm;
        gatesUsed.push(gate.id);
        pushVia(gate.zone);
        zoneMiles[gate.zone] = (zoneMiles[gate.zone] ?? 0) + gate.edge_nm;
        addZoneMiles(midpoint(t1, t2), gate.edge_nm);
      } else {
        polyline.push(b);
        const nm = greatCircleNm(a, b);
        // classify by the leg's own cells; a leg counts as coastal if either end is
        if (g.coastal.get(prev) || g.coastal.get(cur)) coastalNm += nm;
        else openNm += nm;
        addZoneMiles(midpoint(a, b), nm);
      }

      for (const tag of g.straitsAt(cur)) pushVia(tag);
    }

    polyline.push(destination.pos);

    // The declared port positions bracket the snapped grid path; count those
    // approaches so a port up a channel is not silently free. When both ports
    // snapped to the SAME cell the path has no grid legs, so charge at most one
    // approach (the longer): counting both invented distance out of nothing
    // (two co-cell Brazilian ports "traded" 39 nm without leaving the cell).
    const singleCell = found.cells.length === 1;
    const approachNm = singleCell
      ? Math.max(origin.approach_nm, destination.approach_nm)
      : origin.approach_nm + destination.approach_nm;
    coastalNm += approachNm;

    for (const k of Object.keys(zoneMiles)) zoneMiles[k] = round1(zoneMiles[k]);

    return {
      polyline: dedupePolyline(polyline),
      via,
      zoneMiles,
      gatesUsed,
      coastalNm,
      openNm,
      gateNm,
      rawNm: found.nm + approachNm,
    };
  }
}

function fits(gate: Gate, opts: RouteOptions): boolean {
  if (opts.max_draft_m !== undefined && gate.max_draft_m !== null && opts.max_draft_m > gate.max_draft_m) return false;
  if (opts.max_beam_m !== undefined && gate.max_beam_m !== null && opts.max_beam_m > gate.max_beam_m) return false;
  if (opts.max_loa_m !== undefined && gate.max_loa_m !== null && opts.max_loa_m > gate.max_loa_m) return false;
  return true;
}

function midpoint(a: LatLon, b: LatLon): LatLon {
  return [(a[0] + b[0]) / 2, a[1] + shortestLonDelta(a[1], b[1]) / 2];
}

function shortestLonDelta(from: number, to: number): number {
  let d = (to - from) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

function dedupePolyline(path: LatLon[]): LatLon[] {
  const out: LatLon[] = [];
  for (const p of path) {
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  return out;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function cacheKey(from: PortRef, to: PortRef, opts: RouteOptions): string {
  const ref = (r: PortRef) => (typeof r === "string" ? r : `${r.lat.toFixed(4)},${r.lon.toFixed(4)}`);
  return [
    ref(from),
    ref(to),
    (opts.avoid_canals ?? []).slice().sort().join("+"),
    (opts.avoid_zones ?? []).slice().sort().join("+"),
    // allow_zones changes the reachable graph, so it MUST key the cache. Omitting
    // it made an Arctic opt-in silently return the cached non-Arctic route.
    (opts.allow_zones ?? []).slice().sort().join("+"),
    opts.max_draft_m ?? "",
    opts.max_beam_m ?? "",
    opts.max_loa_m ?? "",
    opts.with_alternatives ? "alt" : "",
  ].join("|");
}

export { polylineNm };
