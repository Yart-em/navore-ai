import { knownPorts, greatCircleNm } from "@/lib/engine/routing";
import type { PositionFix } from "./provider";

/**
 * Port-call inference (SOW F4 exotic destinations): a vessel slow or
 * stationary near a routing port is calling at it. Deterministic and honest:
 * slow = < 1 kn, near = within 15 nm of the port's declared position, and the
 * verdict is a fix-counted, timestamped record — an inference, flagged, never
 * presented as a berth confirmation.
 */

export const SLOW_KN = 1.0;
export const NEAR_NM = 15;

export interface InferredCall {
  imo: number;
  port: string;
  at: string;
}

let portIndex: { code: string; lat: number; lon: number }[] | null = null;
function ports(): { code: string; lat: number; lon: number }[] {
  if (!portIndex) portIndex = knownPorts().map((p) => ({ code: p.code, lat: p.lat, lon: p.lon }));
  return portIndex;
}

/** Nearest routing port to a fix, or null beyond NEAR_NM. */
export function nearestPort(lat: number, lon: number): { code: string; nm: number } | null {
  let best: { code: string; nm: number } | null = null;
  for (const p of ports()) {
    const nm = greatCircleNm([lat, lon], [p.lat, p.lon]);
    if (!best || nm < best.nm) best = { code: p.code, nm };
  }
  return best && best.nm <= NEAR_NM ? best : null;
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
