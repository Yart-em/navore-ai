/**
 * navore-routing/v1 — in-house deterministic sea distances.
 *
 * Zero external providers at runtime, zero per-query cost, no network, no clock.
 * The bundled artifact is loaded once and cached for the life of the process.
 *
 *   import { routeBetween } from "@/lib/engine/routing";
 *   const r = routeBetween("NLRTM", "EGALY");
 *   // { distance_nm: 3163.4, via: ["gibraltar"], graph_version: "1.0.0+ne10m-land", … }
 *
 * See ARCHITECTURE.md for how this differs from the spec sketch and why.
 */

import { ARTIFACT_JSON, GRAPH_VERSION } from "./data/routing-graph-v1";
import { Router, type PortRef } from "./router";
import type { RouteOptions, RouteResult, RoutingArtifact } from "./types";
import { riverSegment, assertRiverDraft, withRiverSegment, riverToRiverNm, RIVER_SEGMENTS } from "./river-segments";
export { RIVER_SEGMENTS, riverSegment } from "./river-segments";

export { Router } from "./router";
export type { PortRef } from "./router";
export * from "./errors";
export type {
  Bbox,
  CanalId,
  Calibration,
  Gate,
  PortSnap,
  RouteOptions,
  RouteResult,
  RoutingArtifact,
  Zone,
} from "./types";
export type { LatLon } from "./geodesy";
export { greatCircleNm, densify, polylineNm } from "./geodesy";

export const GRAPH_VERSION_ID = GRAPH_VERSION;

let cachedArtifact: RoutingArtifact | null = null;
let cachedRouter: Router | null = null;

/** The decoded artifact. Parsed on first use, then shared. */
export function loadArtifact(): RoutingArtifact {
  if (!cachedArtifact) cachedArtifact = JSON.parse(ARTIFACT_JSON) as RoutingArtifact;
  return cachedArtifact;
}

/** The process-wide router. Holds the water mask and reusable search scratch. */
export function getRouter(): Router {
  if (!cachedRouter) cachedRouter = new Router(loadArtifact());
  return cachedRouter;
}

/**
 * Sea distance between two ports (spec §4). Throws a typed RoutingError rather
 * than returning a guess — unknown port, unreachable pair, or a vessel that
 * cannot transit any available gate are all loud failures.
 *
 * X13.4: a river-port code (UAREN/UAIZM/UAUST) routes as sea-leg-to/from-
 * gateway + the fixed river segment (river-segments.ts) — never a gridded
 * river path, and the via line says so.
 */
export function routeBetween(from: PortRef, to: PortRef, opts?: RouteOptions): RouteResult {
  const fromRiver = typeof from === "string" ? riverSegment(from) : null;
  const toRiver = typeof to === "string" ? riverSegment(to) : null;
  if (!fromRiver && !toRiver) return getRouter().route(from, to, opts);

  if (fromRiver && toRiver) {
    assertRiverDraft(fromRiver, opts);
    assertRiverDraft(toRiver, opts);
    if (fromRiver.gateway === toRiver.gateway) {
      const nm = riverToRiverNm(fromRiver, toRiver);
      return {
        distance_nm: nm, distance_nm_raw: nm, polyline: [],
        via: [`danube-river (river-to-river ${fromRiver.code}→${toRiver.code}, ${fromRiver.arm === toRiver.arm ? "same arm" : "via Sulina junction"}, fixed segments — advisory)`],
        zone_miles: {}, graph_version: "river-segments/v1",
        distance_source: "navore-routing/v1",
      };
    }
    const sea = getRouter().route(fromRiver.gateway, toRiver.gateway, opts);
    return withRiverSegment(withRiverSegment(sea, fromRiver, "out"), toRiver, "in");
  }
  if (toRiver) {
    assertRiverDraft(toRiver, opts);
    return withRiverSegment(getRouter().route(from, toRiver.gateway, opts), toRiver, "in");
  }
  assertRiverDraft(fromRiver!, opts);
  return withRiverSegment(getRouter().route(fromRiver!.gateway, to, opts), fromRiver!, "out");
}

/** Every port code the artifact can route, with its snapped position. */
export function knownPorts() {
  return loadArtifact().ports;
}

/** Gates wired into the graph, with their dimensional limits. */
export function knownGates() {
  return loadArtifact().gates;
}

/** Named zones available to `avoid_zones` and reported in `zone_miles`. */
export function knownZones() {
  return loadArtifact().zones;
}

/**
 * Interpolated points along a route for weather sampling. Kept here so callers
 * do not have to know the polyline's internal spacing; equivalent to the v0
 * `samplePoints` helper the voyage engine already uses.
 */
export function samplePoints(path: [number, number][], n = 3): [number, number][] {
  if (path.length === 0) return [];
  if (path.length <= n) return path.slice();
  const out: [number, number][] = [];
  for (let i = 1; i <= n; i++) {
    const idx = Math.min(path.length - 1, Math.round(((path.length - 1) * i) / (n + 1)));
    out.push(path[idx]);
  }
  return out;
}

/**
 * Does a 50 nm sweep tile centred here touch ANY navigable water? The sweep
 * uses this to LAND-DROP tiles before spending vendor calls: Orlivka's
 * 2,637 nm circle covers most of inland Europe, and every land tile was a
 * vessel_inradius call that could only return an empty sea. Checked at the
 * centre plus 8 ring points at ~35 nm — a tile centred inland whose rim
 * clips the coast is KEPT (the anchorage it clips is real).
 */
export function tileTouchesWater(lat: number, lon: number, ringNm = 35): boolean {
  const g = getRouter().graph;
  const probe = (la: number, lo: number): boolean => {
    if (la < -89.9 || la > 89.9) return false;
    const snapped = g.snap(la, ((lo + 540) % 360) - 180, 1); // rings=1: the cell itself or its direct ring
    return snapped != null && snapped.nm <= 20; // within one ~15 nm cell
  };
  if (probe(lat, lon)) return true;
  const dLat = ringNm / 60;
  const dLon = ringNm / (60 * Math.max(0.087, Math.abs(Math.cos((lat * Math.PI) / 180))));
  for (const [a, b] of [[dLat, 0], [-dLat, 0], [0, dLon], [0, -dLon], [dLat * 0.7, dLon * 0.7], [dLat * 0.7, -dLon * 0.7], [-dLat * 0.7, dLon * 0.7], [-dLat * 0.7, -dLon * 0.7]] as const) {
    if (probe(lat + a, lon + b)) return true;
  }
  return false;
}
