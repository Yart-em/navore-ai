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
 */
export function routeBetween(from: PortRef, to: PortRef, opts?: RouteOptions): RouteResult {
  return getRouter().route(from, to, opts);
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
