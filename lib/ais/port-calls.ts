import { greatCircleNm } from "@/lib/engine/routing";
import { gazetteerCached, loadGazetteer, type GazetteerPoint, type GazetteerReader } from "@/lib/engine/matching/gazetteer";
import type { PositionFix } from "./provider";

/**
 * Port-call inference (SOW F4 exotic destinations): a vessel slow or
 * stationary near a port is calling at it. Deterministic and honest:
 * slow = < 1 kn, near = within 15 nm of the port's declared position, and the
 * verdict is a fix-counted, timestamped record — an inference, flagged, never
 * presented as a berth confirmation.
 *
 * X55.10: the attribution index is the GAZETTEER's port set (17.5k rows with
 * coordinates), no longer the routing artifact's 178 — a call at a
 * gazetteer-only port (the E2 defect class: the artifact held zero Turkish
 * ports) attributes to the real berth now. The async entry points warm the
 * index once per run (warmPortCallIndex); a cold read THROWS — a missing
 * warm is a wiring bug, named, never a silent empty world.
 */

export const SLOW_KN = 1.0;
/** X23.5: anchorage-width tolerance. Waiting time is most of a call and
 *  anchorages sit well off the berth — 15 nm cut real calls in half (the
 *  X23 live reconstruction: 3 calls found at ~8–15, 20 at 25). */
export const NEAR_NM = 25;

/** Warm the attribution index for this run (the gazetteer read is the shared
 *  canonical one — a re-ask inside the TTL is free). */
export async function warmPortCallIndex(db: GazetteerReader): Promise<GazetteerPoint[]> {
  return (await loadGazetteer(db)).withCoords;
}

function ports(): GazetteerPoint[] {
  const idx = gazetteerCached();
  if (!idx) throw new Error("port-calls: the gazetteer attribution index is cold — the run's entry point awaits loadGazetteer/warmPortCallIndex first (X55.10; the artifact's 178-port index is demoted to routability and never answers identity)");
  return idx.withCoords;
}

export interface InferredCall {
  imo: number;
  port: string;
  at: string;
}

/**
 * X23.7 — the Danube tri-point trap. The river ports are FIXED SEGMENTS
 * (X13.4), not gridded routing ports, so the attribution index never saw
 * them at all; and at the confluence the nearest-UA-port test credits
 * ROMANIAN/MOLDOVAN berths as Ukrainian calls (Giurgiuleşti MD sits 6 nm
 * from Reni, Tulcea RO 10 from Izmail): naive attribution handed +100 to
 * vessels that never touched Ukraine.
 *
 * The fix is nearest-wins across BOTH sets at ≤ 5 nm: the UA river ports
 * below (with coordinates) compete against their non-UA neighbours — a fix
 * 3 nm off Galați records Galați, a fix 3 nm off Reni records Reni. The
 * boundary ports are NOT routing ports; they exist only so attribution
 * cannot mistake them for Ukraine.
 */
export const TRI_POINT_UA_PORTS: { code: string; name: string; lat: number; lon: number }[] = [
  { code: "UAREN", name: "Reni (UA)", lat: 45.476, lon: 28.294 },
  { code: "UAIZM", name: "Izmail (UA)", lat: 45.354, lon: 28.835 },
  { code: "UAUST", name: "Ust-Dunaysk/Kiliia (UA)", lat: 45.467, lon: 29.450 },
  { code: "ROSUL", name: "Sulina (RO, Danube system anchorage)", lat: 45.156, lon: 29.653 },
];

export const TRI_POINT_BOUNDARY_PORTS: { code: string; name: string; lat: number; lon: number }[] = [
  { code: "ROGAL", name: "Galați (RO)", lat: 45.43, lon: 28.05 },
  { code: "ROTUL", name: "Tulcea (RO)", lat: 45.17, lon: 28.80 },
  { code: "MDGIU", name: "Giurgiulești (MD)", lat: 45.48, lon: 28.19 },
  { code: "ROBRA", name: "Brăila (RO)", lat: 45.27, lon: 27.98 },
];
export const TRI_POINT_NM = 5;

/** Nearest gazetteer port to a fix, or null beyond NEAR_NM (X55.10: the
 *  index is the gazetteer's — warm via the run's entry point, cold throws).
 *  Tri-point rule first: within 5 nm, nearest-wins across the UA river ports
 *  AND their non-UA neighbours (the ONLY rule that decides UA-vs-boundary).
 *  Beyond the window the tri sets join the normal index at anchorage width —
 *  X23.5's 25 nm doctrine: waiting time off a river berth IS a call, at
 *  whatever set the berth belongs to (a Galați call at 8 nm records Galați —
 *  a fact, and never UA credit — and a Reni anchorage at 8 nm records Reni). */
export function nearestPort(lat: number, lon: number): { code: string; nm: number } | null {
  let best: { code: string; nm: number } | null = null;
  // bbox prefilter before the haversine — the full gazetteer is ~17.5k rows
  // (25 nm ≈ 0.42°; 1° of slack keeps every candidate), identical results
  for (const p of ports()) {
    if (Math.abs(p.lat - lat) > 1 || Math.abs(p.lon - lon) > 1) continue;
    const nm = greatCircleNm([lat, lon], [p.lat, p.lon]);
    if (!best || nm < best.nm) best = { code: p.code, nm };
  }
  let tri: { code: string; nm: number } | null = null;
  for (const b of [...TRI_POINT_UA_PORTS, ...TRI_POINT_BOUNDARY_PORTS]) {
    const nm = greatCircleNm([lat, lon], [b.lat, b.lon]);
    if (!tri || nm < tri.nm) tri = { code: b.code, nm };
  }
  // the competition window: within it, the nearer set wins — a boundary berth
  // at 3 nm beats a UA port at 7; a UA port at 3 beats the boundary at 6
  if (tri && tri.nm <= TRI_POINT_NM && (best == null || tri.nm < best.nm)) {
    return tri;
  }
  // outside it, the tri sets compete at anchorage width like any port —
  // the boundary trap only bites INSIDE the window, so this cannot
  // reintroduce it (a Galați win at 8 nm is a Galați call, never a UA one)
  const overall = [best, tri].filter((x): x is { code: string; nm: number } => x != null)
    .sort((a, b) => a.nm - b.nm)[0];
  return overall && overall.nm <= NEAR_NM ? overall : null;
}

/** Does this fix look like a port call? Slow + near. */
export function inferCall(fix: PositionFix): InferredCall | null {
  const speed = fix.speedKn ?? (fix.status === "underway" ? 99 : 0);
  if (speed >= SLOW_KN) return null;
  const near = nearestPort(fix.lat, fix.lon);
  if (!near) return null;
  return { imo: fix.imo, port: near.code, at: fix.observedAt };
}

/** Should an open call be closed? The vessel moved on or sped up. */
export function shouldCloseCall(fix: PositionFix, openPort: string): boolean {
  const speed = fix.speedKn ?? (fix.status === "underway" ? 99 : 0);
  if (speed >= SLOW_KN) return true;
  const near = nearestPort(fix.lat, fix.lon);
  return near?.code !== openPort;
}
