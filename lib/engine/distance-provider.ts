import {
  routeBetween as gridRoute,
  UnknownPortError,
  NoRouteError,
  type RouteOptions,
} from "@/lib/engine/routing";
import {
  routeBetween as graphRoute,
  type RouteResult as GraphRouteResult,
} from "@/lib/engine/sea-routing";

/**
 * DistanceProvider — the voyage engine's single door to sea distances.
 *
 * Default: navore-routing/v1 (in-house water-grid engine — real coastlines,
 * land shortcuts inexpressible by construction). Fallback: the v0 waypoint
 * graph, kept until A/B is complete (HANDOFF §5), used only when v1 raises a
 * typed unknown-port/unroutable error — and always labeled in distance_source.
 *
 * The unified result keeps v0's field shape (waypoints/via_suez/path_coords)
 * so voyage.ts barely changes, and adds v1's real value on top:
 * via[], zone_miles (war-risk pricing), graph_version (stamped on estimates).
 * opts (avoid_zones / max_draft_m / avoid_canals / with_alternatives) passes
 * straight through to v1; v0 ignores it by design.
 */

export interface UnifiedRoute {
  distance_nm: number;
  distance_nm_raw?: number;
  waypoints: string[];       // v1 via[] (straits/capes/canals) or v0 node ids
  via: string[];             // v1 canonical list; v0: derived
  via_suez: boolean;
  via_panama: boolean;
  path_coords: [number, number][];
  zone_miles: Record<string, number>; // {} from v0
  graph_version: string;              // "v0-graph" from v0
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

class GraphFallbackProvider implements DistanceProvider {
  readonly source = "routing-graph-v0 (approximation; replace via procurement)";
  async route(from: string, to: string): Promise<UnifiedRoute> {
    const r: GraphRouteResult = graphRoute(from, to);
    return {
      distance_nm: r.distance_nm,
      waypoints: r.waypoints,
      via: r.waypoints.map((w) => w.toLowerCase()),
      via_suez: r.via_suez,
      via_panama: r.via_panama,
      path_coords: r.path_coords,
      zone_miles: {},
      graph_version: "v0-graph",
      distance_source: r.distance_source,
    };
  }
}

/** v1 first; on a typed "cannot know" error, fall back to v0 with the label. */
class CompositeProvider implements DistanceProvider {
  readonly source = "composite(v1→v0)";
  constructor(
    private primary: DistanceProvider,
    private fallback: DistanceProvider,
  ) {}
  async route(from: string, to: string, opts?: RouteOptions): Promise<UnifiedRoute> {
    try {
      return await this.primary.route(from, to, opts);
    } catch (e) {
      if (e instanceof UnknownPortError || e instanceof NoRouteError) {
        const r = await this.fallback.route(from, to);
        r.distance_source = `FALLBACK v0 — v1 said: ${(e as Error).message}`;
        return r;
      }
      throw e; // every other failure is loud, per spec §5.5 — never a guess
    }
  }
}

export function getDistanceProvider(): DistanceProvider {
  return new CompositeProvider(new GridRoutingProvider(), new GraphFallbackProvider());
}
