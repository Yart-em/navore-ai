import { RoutingError } from "@/lib/engine/routing/errors";
import type { RouteOptions, RouteResult } from "@/lib/engine/routing/types";

/**
 * X13.4 — river gateways (data layer). The water grid cannot route rivers
 * and must not pretend to: river ports are FIXED TARIFFED SEGMENTS from a
 * sea gateway — the canal pattern reused: gateway + fixed river nm + draft
 * cap + advisory note, never a gridded path. `UnknownPortError` keeps
 * throwing for river ports NOT baked here.
 *
 * Distances are advisory figures from standard Danube pilotage (Sulina
 * channel ≈ 80 nm Constanța→Sulina roadstead; Sulina→Reni ≈ 70 nm;
 * Sulina→Izmail ≈ 85 nm). The draft cap is the sea_river class limit from
 * the SOW (≤ ~4.7 m). The wrapper lives in index.ts (no import cycle).
 */

export interface RiverSegment {
  code: string;
  name: string;
  /** artifact port code of the sea gateway */
  gateway: string;
  /** fixed river distance gateway → port, nm (advisory) */
  river_nm: number;
  draft_cap_m: number;
  /** which delta arm the port sits on — river-to-river math differs by arm */
  arm: "sulina" | "chilia";
  note: string;
}

export const RIVER_SEGMENTS: RiverSegment[] = [
  {
    code: "UAREN", name: "Reni", gateway: "ROCND", river_nm: 150, draft_cap_m: 4.7, arm: "chilia",
    note: "Constanța→Sulina channel≈80 nm + Sulina→Reni≈70 nm (advisory Danube pilotage); draft ≤4.7 m",
  },
  {
    code: "UAIZM", name: "Izmail", gateway: "ROCND", river_nm: 165, draft_cap_m: 4.7, arm: "chilia",
    note: "Constanța→Sulina channel≈80 nm + Sulina→Izmail≈85 nm (advisory Danube pilotage); draft ≤4.7 m",
  },
  {
    code: "UAUST", name: "Ust-Dunaysk/Kiliia", gateway: "ROCND", river_nm: 130, draft_cap_m: 4.7, arm: "sulina",
    note: "Constanța→Sulina channel≈80 nm + Sulina→Ust-Dunaysk≈50 nm (advisory Danube pilotage); draft ≤4.7 m",
  },
];

/** The shared roadstead leg every delta path crosses, nm (Sulina junction). */
export const DELTA_JUNCTION_NM = 80;

/** River-to-river inside the delta: same arm is the segments' difference;
 *  crossing arms routes down to the junction and back up (never the naive
 *  difference, which crosses land). */
export function riverToRiverNm(a: RiverSegment, b: RiverSegment): number {
  if (a.arm === b.arm) return Math.abs(a.river_nm - b.river_nm);
  return Math.abs(a.river_nm - DELTA_JUNCTION_NM) + Math.abs(b.river_nm - DELTA_JUNCTION_NM);
}

const byCode = new Map(RIVER_SEGMENTS.map((s) => [s.code, s]));

export function riverSegment(code: string): RiverSegment | null {
  return byCode.get(code) ?? null;
}

export function assertRiverDraft(s: RiverSegment, opts?: RouteOptions): void {
  if (opts?.max_draft_m != null && opts.max_draft_m > s.draft_cap_m) {
    throw new RoutingError(
      `draft ${opts.max_draft_m} m exceeds the ${s.name} river cap ${s.draft_cap_m} m — this vessel never transits ${s.code} (X13.4)`,
      "river-segments/v1",
    );
  }
}

export function withRiverSegment(base: RouteResult, s: RiverSegment, direction: "in" | "out"): RouteResult {
  return {
    ...base,
    distance_nm: Math.round((base.distance_nm + s.river_nm) * 10) / 10,
    distance_nm_raw: Math.round(((base.distance_nm_raw ?? base.distance_nm) + s.river_nm) * 10) / 10,
    via: [...base.via, `danube-river (fixed segment ${s.river_nm} nm ${direction === "in" ? `${s.gateway}→${s.code}` : `${s.code}→${s.gateway}`}, draft ≤${s.draft_cap_m} m — advisory, never gridded)`],
  };
}
