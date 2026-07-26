import { resolveRegion } from "@/lib/market-cells";
import type { WatchEvent } from "./detect";
import type { ProfileFootprint } from "./score";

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

/**
 * Resolve a desk footprint's raw tokens (UN/LOCODEs or names) to the port names
 * + basins the scorer matches on — the profile-side mirror of `enrichEvent`.
 * F9 stores lane/inquiry/watched endpoints as codes ("EGALY"); events are
 * enriched to names/regions ("Alexandria"/"Med"). Without this the two halves
 * speak different vocabularies and every tier scores at the floor. Idempotent
 * on already-resolved footprints (a region/name token resolves to itself).
 */
export function enrichProfile(fp: ProfileFootprint, ports: Map<string, PortInfo>): ProfileFootprint {
  const tokenName = (tok: string | null): string | null => {
    if (!tok) return null;
    const info = ports.get(tok) ?? ports.get(tok.toUpperCase());
    return info ? info.name : tok; // a name/region passes through unchanged
  };
  const tokenRegion = (tok: string | null): string | null => {
    if (!tok) return null;
    const info = ports.get(tok) ?? ports.get(tok.toUpperCase());
    return info ? info.region : resolveRegion(tok);
  };
  return {
    deskId: fp.deskId,
    tenantId: fp.tenantId,
    watchedCells: fp.watchedCells,
    lanes: fp.lanes.map((l) => ({ load: tokenRegion(l.load), disch: tokenRegion(l.disch) })),
    watchedPorts: fp.watchedPorts.map((p) => tokenName(p)).filter((p): p is string => !!p),
    activeInquiries: fp.activeInquiries.map((q) => ({ loadPort: tokenName(q.loadPort), dischPort: tokenName(q.dischPort) })),
    // already basins — enrichment must not strip them (it would re-floor the tier)
    inquiryRegions: fp.inquiryRegions,
  };
}
