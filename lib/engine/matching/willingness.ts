/**
 * X55.9 — ONE willingness read path (X40.5d/X44.11 win; the disjoint copy
 * closes). The risk checks a candidate must clear — the dwell quarantine,
 * the blocked-port trio, and the UA_CREDIT_PORTS allowlist — live here ONCE
 * and are consumed by BOTH the x40 lane (the board) and the copilot
 * open-tonnage instrument (chat). Before this module the checks lived only
 * in the lane (x40-lane.ts), so a lane-quarantined hull could rank cohort-A
 * in chat. Now a fossil Mykolaiv-class position reads the SAME verdict on
 * both planes — named, never a silent divergence.
 *
 * The primitives stay in their homes: dwellQuarantine/blockedPort in
 * risk-gates.ts, the allowlist in rings.ts. This module is the ONE
 * composition both read paths consume — re-exports included, so no consumer
 * ever wires a local copy (the verify-round N6 drift lesson).
 */
import { dwellQuarantine, blockedPort } from "./risk-gates";
import { x40Config, type X40Config } from "./x40-config";
import { UA_CREDIT_PORTS } from "@/lib/discovery/rings";

/** The UA-credit allowlist (X23.7): Reni / Izmail / Ust-Dunaysk — the ONLY
 *  ports whose calls prove willingness. Re-exported from its rings home so
 *  both read paths hang off this one module. */
export { UA_CREDIT_PORTS };

/** The allowlist enforced IN CODE. The SQL `.in()` filter is the first wall;
 *  this is the second — a UA port NOT on the list (an Odesa-class call) never
 *  earns the willingness credit, whatever a query handed back. */
export function isUaCreditPort(port: string | null | undefined): boolean {
  return port != null && UA_CREDIT_PORTS.has(port.trim().toUpperCase());
}

export interface WillingnessRiskInput {
  /** days stationary at one spot (history-derived, or idle_hours/24 on the
   *  AIS-inference plane); null = no dwell evidence — NOT evidence of motion */
  daysStationary?: number | null;
  /** her current/last fix, when one exists */
  position?: { lat?: number | null; lon?: number | null } | null;
  destinationCode?: string | null;
  destinationText?: string | null;
  openPortCode?: string | null;
}

export interface WillingnessRiskVerdict {
  quarantined: boolean;
  /** the FIRST failing check in the lane's own priority order (dwell →
   *  sitting → destination → open) — the reason the board shows */
  reason: string | null;
  /** every failing check, named — a hull can fail several at once */
  reasons: string[];
}

/**
 * X40.5d — the trapped fleet: blockaded ports are graveyards, and dwell past
 * the limit is laid-up, regardless of every other signal. The exact checks
 * the lane ran inline (same order, same strings), now the single read path
 * for both the board and chat.
 */
export function willingnessRiskVerdict(input: WillingnessRiskInput, cfg: X40Config = x40Config()): WillingnessRiskVerdict {
  const reasons: string[] = [];
  const dwell = dwellQuarantine(input.daysStationary ?? null, cfg);
  if (dwell) reasons.push(dwell);
  const sitting = input.position?.lat != null && input.position?.lon != null
    ? blockedPort({ lat: input.position.lat, lon: input.position.lon })
    : null;
  if (sitting) reasons.push(`position is ${sitting} (blocked port) — stuck since 2022, not tonnage; the AIS is a fossil (X40.5d)`);
  const dest = blockedPort({ code: input.destinationCode ?? null, text: input.destinationText ?? null });
  if (dest) reasons.push(`destination is ${dest} (blocked port) — the transit-time from it is fiction; stale AIS (X40.5d)`);
  const open = blockedPort({ code: input.openPortCode ?? null });
  if (open) reasons.push(`open position is ${open} (blocked port) — she is not tonnage (X40.5d)`);
  return { quarantined: reasons.length > 0, reason: reasons[0] ?? null, reasons };
}
