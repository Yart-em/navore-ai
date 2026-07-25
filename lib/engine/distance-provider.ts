import { routeBetween, type RouteResult } from "@/lib/engine/sea-routing";

/**
 * DistanceProvider abstraction (review fix #2).
 * The routing graph is a v0 approximation; production distances should come
 * from a real sea-routing provider. Implementations:
 *   - SeaRoutesProvider: api.searoutes.com (needs SEAROUTES_API_KEY — add to
 *     procurement; until then the graph is the honest fallback, and every
 *     output carries distance_source so consumers know which they got)
 *   - Netpas: later, per SOW
 */

export interface DistanceProvider {
  readonly source: string;
  route(from: string, to: string): Promise<RouteResult>;
}

class RoutingGraphProvider implements DistanceProvider {
  readonly source = "routing-graph-v0 (approximation; replace via procurement)";
  async route(from: string, to: string): Promise<RouteResult> {
    return routeBetween(from, to);
  }
}

class SeaRoutesProvider implements DistanceProvider {
  readonly source = "searoutes.com API";
  constructor(private apiKey: string) {}
  async route(from: string, to: string): Promise<RouteResult> {
    // TODO: wire when SEAROUTES_API_KEY is procured — endpoint + port-code
    // mapping to be validated against their docs. Falling back explicitly
    // keeps the engine honest rather than silently approximate.
    void this.apiKey;
    return { ...(await routeBetween(from, to)), distance_source: "routing-graph-v0 (searoutes key present, integration pending)" };
  }
}

export function getDistanceProvider(): DistanceProvider {
  const key = process.env.SEAROUTES_API_KEY;
  return key ? new SeaRoutesProvider(key) : new RoutingGraphProvider();
}
