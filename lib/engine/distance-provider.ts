import {
  routeBetween as gridRoute,
  type RouteOptions,
} from "@/lib/engine/routing";

/**
 * DistanceProvider — the voyage engine's single door to sea distances.
 *
 * navore-routing/v1 (in-house water-grid engine — real coastlines, land
 * shortcuts inexpressible by construction) is the only provider. The v0
 * waypoint graph was deleted after the A/B: it under-reported 25–51% wherever
 * a continent stood in the way (Rotterdam→Alexandria 1,684 vs Pub 151 3,164),
 * while v1 lands within ±7% of Pub 151 on all 36 gated golden pairs. Typed
 * routing errors (UnknownPortError / NoRouteError / UnroutableOriginError)
 * propagate loud per spec §5.5 — never a guessed number.
 *
 * The unified result keeps the legacy field shape (waypoints/via_suez/
 * path_coords) so voyage.ts barely changes, and carries v1's real value:
 * via[], zone_miles (war-risk pricing), graph_version (stamped on estimates).
 * opts (avoid_zones / max_draft_m / avoid_canals / with_alternatives) passes
 * straight through.
 */

export interface UnifiedRoute {
  distance_nm: number;
  distance_nm_raw?: number;
  waypoints: string[];       // v1 via[] (straits/capes/canals)
  via: string[];             // v1 canonical list
  via_suez: boolean;
  via_panama: boolean;
  path_coords: [number, number][];
  zone_miles: Record<string, number>;
  graph_version: string;
  distance_source: string;
}

export interface DistanceProvider {
  readonly source: string;
  route(from: string, to: string, opts?: RouteOptions): Promise<UnifiedRoute>;
}

class GridRoutingProvider implements DistanceProvider {
  readonly source = "navore-routing/v1";
  async route(from: string, to: string, opts?: RouteOptions): Promise<UnifiedRoute> {
    const r = gridRoute(from, to, opts);
    return {
      distance_nm: r.distance_nm,
      distance_nm_raw: r.distance_nm_raw,
      waypoints: r.via,
      via: r.via,
      via_suez: r.via.includes("suez"),
      via_panama: r.via.includes("panama"),
      path_coords: r.polyline as [number, number][],
      zone_miles: r.zone_miles ?? {},
      graph_version: r.graph_version,
      distance_source: `${this.source} (${r.graph_version})`,
    };
  }
}

export function getDistanceProvider(): DistanceProvider {
  return new GridRoutingProvider();
}
