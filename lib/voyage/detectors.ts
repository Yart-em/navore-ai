/**
 * The voyage watcher detectors (Market-Execution-SOW X5.4/X5.6): pure
 * functions, thresholds as named constants — the F10 pattern exactly. Voyage
 * state in, typed WatchEvents out; desk relevance is the F10 scorer's job.
 *
 * Dedup semantics (the acceptance rule "all events dedupe on eventKey"):
 *   eta_slip / laycan_at_risk — one event per voyage per UTC day;
 *   awaiting_berth            — one event per port call (a new call re-alerts);
 *   deviation                 — one event per contradicting position check.
 */

import type { WatchEvent } from "@/lib/watcher/detect";

/** X5.4 thresholds — pinned by tests, changed by deliberation. */
export const ETA_SLIP_THRESHOLD_DAYS = 1.0;
export const LAYCAN_RISK_BUFFER_DAYS = 1.0;
export const AWAITING_BERTH_MIN_HOURS = 24;
export const DEVIATION_THRESHOLD_NM = 150;

const DAY_MS = 86_400_000;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

const corroborated = { nSources: 1, singleSource: true };

/** ETA moved > threshold vs plan (either direction — early matters to laytime too). */
export function etaSlipEvent(input: {
  voyageId: string;
  vesselName: string;
  load: string | null;
  disch: string | null;
  plannedEta: string;
  forecastEta: string;
  now: Date;
}): WatchEvent | null {
  const slipDays = (Date.parse(input.forecastEta) - Date.parse(input.plannedEta)) / DAY_MS;
  if (!Number.isFinite(slipDays) || Math.abs(slipDays) < ETA_SLIP_THRESHOLD_DAYS) return null;
  return {
    topic: "eta_slip",
    eventKey: `eta_slip:${input.voyageId}:${dayKey(input.now)}`,
    ports: [input.load, input.disch].filter((p): p is string => !!p),
    portNames: [],
    regions: [],
    cellIds: [],
    routeIds: [],
    magnitude: Math.min(1, Math.abs(slipDays) / 5),
    corroboration: corroborated,
    facts: {
      vessel: input.vesselName,
      planned_eta: input.plannedEta,
      forecast_eta: input.forecastEta,
      slip_days: Math.round(slipDays * 10) / 10,
      direction: slipDays > 0 ? "late" : "early",
    },
    sourceRefs: { voyage_id: input.voyageId },
  };
}

/** Forecast ETA past cancelling − buffer → the fixture itself is at risk. */
export function laycanAtRiskEvent(input: {
  voyageId: string;
  vesselName: string;
  load: string | null;
  disch: string | null;
  forecastEta: string;
  cancelling: string; // laycan_to / cancelling date
  now: Date;
}): WatchEvent | null {
  const marginDays = (Date.parse(input.cancelling) - Date.parse(input.forecastEta)) / DAY_MS;
  if (!Number.isFinite(marginDays) || marginDays >= LAYCAN_RISK_BUFFER_DAYS) return null;
  return {
    topic: "laycan_at_risk",
    eventKey: `laycan_at_risk:${input.voyageId}:${dayKey(input.now)}`,
    ports: [input.load, input.disch].filter((p): p is string => !!p),
    portNames: [],
    regions: [],
    cellIds: [],
    routeIds: [],
    magnitude: marginDays < 0 ? 1 : 0.7,
    corroboration: corroborated,
    facts: {
      vessel: input.vesselName,
      forecast_eta: input.forecastEta,
      cancelling: input.cancelling,
      margin_days: Math.round(marginDays * 10) / 10,
    },
    sourceRefs: { voyage_id: input.voyageId },
  };
}

/** AIS idle at the destination anchorage ≥ N h → laytime is accruing (feeds X5.5). */
export function awaitingBerthEvent(input: {
  voyageId: string;
  vesselName: string;
  port: string;
  portCallId: number;
  idleHours: number;
}): WatchEvent | null {
  if (input.idleHours < AWAITING_BERTH_MIN_HOURS) return null;
  return {
    topic: "awaiting_berth",
    eventKey: `awaiting_berth:${input.voyageId}:${input.portCallId}`,
    ports: [input.port],
    portNames: [],
    regions: [],
    cellIds: [],
    routeIds: [],
    magnitude: Math.min(1, input.idleHours / 96),
    corroboration: corroborated,
    facts: {
      vessel: input.vesselName,
      port: input.port,
      idle_hours: Math.round(input.idleHours),
      note: "AIS-inferred idle at anchorage — an inference, not a berth confirmation",
    },
    sourceRefs: { voyage_id: input.voyageId, port_call_id: input.portCallId },
  };
}

/**
 * X5.6: a position-check CONTRADICTS on a voyage vessel (owner claims one
 * place, AIS shows another), or the fix sits off the leg corridor by > N nm.
 */
export function deviationEvent(input: {
  voyageId: string;
  vesselName: string;
  basis: "position_check" | "corridor";
  detail: string;
  referenceId: number | string;
  ports?: string[];
}): WatchEvent {
  return {
    topic: "deviation",
    eventKey: `deviation:${input.voyageId}:${input.referenceId}`,
    ports: input.ports ?? [],
    portNames: [],
    regions: [],
    cellIds: [],
    routeIds: [],
    magnitude: 0.8,
    corroboration: corroborated,
    facts: { vessel: input.vesselName, basis: input.basis, detail: input.detail },
    sourceRefs: { voyage_id: input.voyageId, reference_id: input.referenceId },
  };
}

/**
 * Distance from a fix to the leg corridor (equirectangular approximation —
 * honest at these scales, documented; nm per degree lat = 60, lon scaled by
 * cos of the mean latitude). Used for the corridor half of deviation.
 */
export function corridorDeviationNm(
  fix: { lat: number; lon: number },
  from: { lat: number; lon: number },
  to: { lat: number; lon: number },
): number {
  const latRad = (((from.lat + to.lat) / 2) * Math.PI) / 180;
  const kx = 60 * Math.cos(latRad);
  const ky = 60;
  // longitude deltas wrap at the antimeridian — a Shanghai→Seattle chord is
  // +116°, not −244° (raw deltas sent the corridor the long way round the
  // planet and fired false deviations on trans-Pacific voyages)
  const wrap = (d: number): number => ((d + 540) % 360) - 180;
  const ax = wrap(fix.lon - from.lon) * kx;
  const ay = (fix.lat - from.lat) * ky;
  const bx = wrap(to.lon - from.lon) * kx;
  const by = (to.lat - from.lat) * ky;
  const b2 = bx * bx + by * by;
  if (b2 < 1e-9) return Math.hypot(ax, ay);
  const t = Math.max(0, Math.min(1, (ax * bx + ay * by) / b2));
  return Math.hypot(ax - t * bx, ay - t * by);
}
