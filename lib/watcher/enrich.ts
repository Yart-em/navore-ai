import { resolveRegion } from "@/lib/market-cells";
import type { WatchEvent } from "./detect";

/**
 * F10 watcher — ENRICHMENT (pure). Detectors emit UN/LOCODE ports and route
 * ids; desks store port NAMES and lane REGIONS. This layer bridges the seam:
 * given lookup maps the orchestrator built from the ports/routes/regions
 * tables, it fills `portNames` and `regions` on each event so the scorer can
 * match. Kept pure and separate so the maps are trivially testable.
 */

export interface PortInfo { name: string; region: string | null }
export interface RouteInfo { loadRegion: string | null; dischRegion: string | null }

export interface EnrichMaps {
  /** unlocode → {name, region} */
  ports: Map<string, PortInfo>;
  /** route_id → {loadRegion, dischRegion} */
  routes: Map<number, RouteInfo>;
  /** market_cell_id → route_id (for cell → lane regions) */
  cellRoute: Map<number, number>;
}

export function enrichEvent(event: WatchEvent, maps: EnrichMaps): WatchEvent {
  const portNames = new Set<string>();
  const regions = new Set<string>();

  for (const code of event.ports) {
    const info = maps.ports.get(code);
    if (info) {
      portNames.add(info.name);
      if (info.region) regions.add(info.region);
    } else {
      // Unknown port: fall back to resolving the code text itself so a desk
      // that literally watches the code, or a name-shaped "port", still matches.
      const r = resolveRegion(code);
      if (r) regions.add(r);
      portNames.add(code);
    }
  }

  for (const rid of event.routeIds) {
    const info = maps.routes.get(rid);
    if (info?.loadRegion) regions.add(info.loadRegion);
    if (info?.dischRegion) regions.add(info.dischRegion);
  }

  for (const cid of event.cellIds) {
    const rid = maps.cellRoute.get(cid);
    if (rid != null) {
      const info = maps.routes.get(rid);
      if (info?.loadRegion) regions.add(info.loadRegion);
      if (info?.dischRegion) regions.add(info.dischRegion);
    }
  }

  return { ...event, portNames: [...portNames], regions: [...regions] };
}
