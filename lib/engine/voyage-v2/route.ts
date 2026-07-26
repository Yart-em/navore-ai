/**
 * S1 Route (Voyage-Estimator-Spec §3): itinerary legs → the routing engine.
 *
 * A row with an explicit `nm` keeps it (user-entered leg). A row without `nm`
 * is resolved through navore-routing/v1 — distance, ECA-mile split (the `eca_*`
 * zones), via[] and zone_miles — provided both its endpoints carry UN/LOCODEs.
 * A leg we cannot resolve and the user did not enter is a typed failure, never
 * a silent 0-mile leg.
 */

import { routeBetween, RoutingError, knownZones } from "@/lib/engine/routing";
import type { RouteResult } from "@/lib/engine/routing";
import type { EstimateInput, Flagged, Provenance } from "./types";

export class VoyageRouteError extends Error {
  readonly rowIndex: number;
  constructor(message: string, rowIndex: number) {
    super(message);
    this.name = "VoyageRouteError";
    this.rowIndex = rowIndex;
  }
}

export interface ResolvedLeg {
  from: string;
  to: string;
  nm: number;
  eca_nm: number;
  distance_source: Flagged<string>;
  via: string[];
  zone_miles: Record<string, number>;
  /** Routed path for weather sampling (S1). Absent on user-entered legs. */
  polyline?: [number, number][];
}

export interface ResolvedInput extends EstimateInput {
  route: {
    legs: ResolvedLeg[];
    graph_version: string | null;
    /** zone_miles summed over the itinerary (risk zones feed the S7 security stack). */
    zone_miles: Record<string, number>;
  };
}

let ecaZoneIds: string[] | null = null;
function ecaZones(): string[] {
  if (!ecaZoneIds) ecaZoneIds = knownZones().filter((z) => z.kind === "eca").map((z) => z.id);
  return ecaZoneIds;
}

export function ecaMilesOf(r: RouteResult): number {
  let nm = 0;
  for (const z of ecaZones()) nm += r.zone_miles[z] ?? 0;
  return Math.min(nm, r.distance_nm);
}

export function resolveLegs(input: EstimateInput): ResolvedInput {
  const rows = input.rows.map((r) => ({ ...r }));
  const legs: ResolvedLeg[] = [];
  const zoneMiles: Record<string, number> = {};
  let graphVersion: string | null = null;

  const addZoneMiles = (zm: Record<string, number>) => {
    for (const [z, nm] of Object.entries(zm)) zoneMiles[z] = (zoneMiles[z] ?? 0) + nm;
  };

  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const row = rows[i];
    const from = prev.unlocode;
    const to = row.unlocode;
    if (row.nm != null) {
      legs.push({
        from: prev.port, to: row.port, nm: row.nm, eca_nm: Math.min(row.eca ?? 0, row.nm),
        distance_source: { value: "user-entered leg", source: "user" }, via: [], zone_miles: {},
      });
      continue;
    }
    if (!from || !to) {
      throw new VoyageRouteError(
        `leg ${prev.port} → ${row.port} has no distance and no UN/LOCODE to route by — enter nm or tag the ports`,
        i,
      );
    }
    let r: RouteResult;
    try {
      r = routeBetween(from, to);
    } catch (err) {
      if (err instanceof RoutingError) {
        throw new VoyageRouteError(`leg ${prev.port} → ${row.port}: ${err.message}`, i);
      }
      throw err;
    }
    graphVersion = r.graph_version;
    if (row.eca == null) row.eca = ecaMilesOf(r);
    row.nm = r.distance_nm;
    addZoneMiles(r.zone_miles);
    legs.push({
      from: prev.port, to: row.port, nm: r.distance_nm, eca_nm: row.eca,
      distance_source: { value: r.distance_source, source: "sourced" }, via: r.via, zone_miles: r.zone_miles,
      polyline: r.polyline,
    });
  }

  const flags: Record<string, Flagged<unknown>> = { ...(input.flags ?? {}) };
  flags.distance = {
    value: legs.every((l) => l.distance_source.source === "sourced")
      ? "navore-routing/v1"
      : "navore-routing/v1 + user-entered legs",
    source: legs.every((l) => l.distance_source.source === "sourced") ? "sourced" : "user",
  };

  return {
    ...input,
    rows,
    flags,
    route: { legs, graph_version: graphVersion, zone_miles: zoneMiles },
  };
}
