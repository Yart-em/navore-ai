/**
 * AIS-inferred openings (Market-Execution-SOW X2.7): the tonnage source that
 * exists even when nobody's inbox mentioned the ship. A vessel whose latest
 * port call is OPEN and has dwelt ≥ N hours is — as far as the fixes can
 * tell — discharged and idle: an inferred open position.
 *
 * This is INFERENCE, and it is labelled as such end to end
 * (`source='ais_inferred'`, the basis string says exactly what was seen). It
 * never outranks a heard position: the pool gives it the floor confidence,
 * and a real open-tonnage row for the same vessel always wins the dedupe.
 */

export interface PortCallLike {
  imo: number;
  port: string; // UN/LOCODE when resolvable (port_calls convention)
  first_seen_at: string;
  last_seen_at: string;
  departed_at: string | null;
}

export interface InferredOpening {
  imo: number;
  open_port: string;
  open_date: string; // ISO day of the freshest fix
  idle_hours: number;
  basis: string;
}

/** A call must dwell at least this long before "still there" reads as "open". */
export const AIS_INFERENCE_MIN_DWELL_H = 24;

/** X13.3: small tonnage turns in days, not weeks — shorter idle threshold. */
export const AIS_INFERENCE_MIN_DWELL_SMALL_H = 12;

export function inferOpeningsFromPortCalls(
  calls: readonly PortCallLike[],
  minDwellH: number = AIS_INFERENCE_MIN_DWELL_H,
): InferredOpening[] {
  return inferOpeningStates(calls, { minDwellH })
    .filter((o) => o.state === "open")
    // state === "open" entries always carry a port — the null lane is open_signal-only
    .map((o) => ({ imo: o.imo, open_port: o.open_port as string, open_date: o.open_date, idle_hours: o.idle_hours, basis: o.basis }));
}

/* ═══════════════════════ X14.3 — the state ladder ═══════════════════════ */

export type OpeningState = "discharging" | "open" | "departed_ballast" | "open_signal";

export interface StatefulOpening {
  imo: number;
  /** null ONLY for open_signal on a departed vessel: no readable open port
   *  exists (that is the point of "to order") — never the port she left */
  open_port: string | null;
  open_date: string; // ISO day of the freshest fix
  idle_hours: number;
  basis: string;
  state: OpeningState;
  /** discharging only: hours until expected open (port-median pace − elapsed), floored */
  opens_in_hours?: number;
  /** open_signal only (X14.2b): the matched marker label ("TO ORDER"…) */
  open_marker?: string;
}

/** The pace statistics a port's own history yields. Fewer than MIN_PACE_CALLS
 *  completed calls → no pace, and "discharging" is never guessed for it. */
export const MIN_PACE_CALLS = 3;
/** "opens in" is never promised tighter than this — pace medians are coarse. */
export const MIN_OPENS_IN_H = 6;

/** Median completed dwell per port, from the calls themselves. */
export function dischargePaceH(calls: readonly PortCallLike[]): Map<string, number> {
  const dwellByPort = new Map<string, number[]>();
  for (const c of calls) {
    if (c.departed_at == null) continue;
    const dwellH = (Date.parse(c.departed_at) - Date.parse(c.first_seen_at)) / 3_600_000;
    if (!Number.isFinite(dwellH) || dwellH <= 0) continue;
    (dwellByPort.get(c.port) ?? dwellByPort.set(c.port, []).get(c.port)!).push(dwellH);
  }
  const pace = new Map<string, number>();
  for (const [port, dwells] of dwellByPort) {
    if (dwells.length < MIN_PACE_CALLS) continue;
    dwells.sort((a, b) => a - b);
    pace.set(port, dwells[Math.floor(dwells.length / 2)]);
  }
  return pace;
}

/**
 * The three-state openings ladder (X14.3), each state flagged with its basis:
 *   discharging      — at berth, still working (dwell below the port's own
 *                      median pace): the outreach window BEFORE the ship is
 *                      officially open; opens_in ≈ pace − elapsed (assumed).
 *   open             — today's rule: idle ≥ dwell threshold.
 *   departed_ballast — left port in ballast with a readable destination:
 *                      open-on-arrival candidate for ports near it.
 * All three are INFERENCE (ais_inferred provenance, floor confidence); a
 * heard position always outranks them (X2.7 unchanged).
 */
export function inferOpeningStates(
  calls: readonly PortCallLike[],
  opts: {
    minDwellH?: number;
    /** X13.3: small tonnage turns in days — per-imo dwell threshold
     *  (12h under this, 24h above) keyed by the vessel's size */
    smallTonnageByImo?: (imo: number) => boolean;
    /** imo → ballast assessment (X14.2), for the departed_ballast leg */
    ballastByImo?: (imo: number) => { state: "ballast" | "not_ballast" | "no_reference" } | null;
    /** imo → AIS destination text, if the network reports one */
    destinationByImo?: (imo: number) => string | null;
    /** imo → matched open-marker label (X14.2b: "TO ORDER"-class self-declared
     *  open signals), if the destination broadcast carries one */
    openMarkerByImo?: (imo: number) => string | null;
  } = {},
): StatefulOpening[] {
  const defaultDwellH = opts.minDwellH ?? AIS_INFERENCE_MIN_DWELL_H;
  const minDwellFor = (imo: number): number =>
    opts.smallTonnageByImo?.(imo) ? AIS_INFERENCE_MIN_DWELL_SMALL_H : defaultDwellH;
  const pace = dischargePaceH(calls);
  const latestByImo = new Map<number, PortCallLike>();
  for (const c of calls) {
    const cur = latestByImo.get(c.imo);
    if (!cur || c.last_seen_at > cur.last_seen_at) latestByImo.set(c.imo, c);
  }

  const openings: StatefulOpening[] = [];
  for (const c of latestByImo.values()) {
    const dwellH = (Date.parse(c.last_seen_at) - Date.parse(c.first_seen_at)) / 3_600_000;
    if (!Number.isFinite(dwellH)) continue;
    // X14.2b: the self-declared open signal rides every branch — a vessel
    // broadcasting "TO ORDER" never sinks to the cold bucket unseen
    const marker = opts.openMarkerByImo?.(c.imo) ?? null;

    if (c.departed_at == null) {
      if (dwellH >= minDwellFor(c.imo)) {
        openings.push({
          imo: c.imo, open_port: c.port, open_date: c.last_seen_at.slice(0, 10), idle_hours: Math.round(dwellH),
          state: "open",
          // the marker rides EVERY branch as a field, not just the basis text —
          // the rings read it (a dwelt-open broadcaster never ranks cold either)
          ...(marker ? { open_marker: marker } : {}),
          basis: `ais_inferred: stationary/idle at ${c.port} for ${Math.round(dwellH)}h as of ${c.last_seen_at.slice(0, 10)}${marker ? ` — ALSO broadcasting "${marker}" (self-declared open, X14.2b)` : ""} — never a heard position`,
        });
        continue;
      }
      // discharging: still inside the port's own median working pace
      const portPaceH = pace.get(c.port);
      if (portPaceH != null && dwellH < portPaceH) {
        const opensIn = Math.max(MIN_OPENS_IN_H, Math.round(portPaceH - dwellH));
        openings.push({
          imo: c.imo, open_port: c.port, open_date: c.last_seen_at.slice(0, 10), idle_hours: Math.round(dwellH),
          state: "discharging",
          opens_in_hours: opensIn,
          ...(marker ? { open_marker: marker } : {}),
          basis: `ais_inferred: at berth at ${c.port} for ${Math.round(dwellH)}h (median discharge pace here ${Math.round(portPaceH)}h) — prospective open in ≈${opensIn}h (assumed)${marker ? ` — ALSO broadcasting "${marker}" (X14.2b)` : ""}, never a heard position`,
        });
      } else if (marker) {
        // below every dwell/pace threshold — the ladder alone would emit
        // NOTHING for her; the broadcast is the only evidence, and it is
        // explicit: self-declared open, willingness unknown (X14.2b)
        openings.push({
          imo: c.imo, open_port: c.port, open_date: c.last_seen_at.slice(0, 10), idle_hours: Math.round(dwellH),
          state: "open_signal",
          open_marker: marker,
          basis: `ais_inferred: broadcasting "${marker}" at ${c.port} — self-declared open (X14.2b); willingness unknown, availability self-declared, never a heard position`,
        });
      }
      continue;
    }

    // departed: ballast + readable destination → open-on-arrival
    const ballast = opts.ballastByImo?.(c.imo);
    const destination = opts.destinationByImo?.(c.imo) ?? null;
    if (ballast?.state === "ballast" && destination) {
      openings.push({
        imo: c.imo, open_port: destination, open_date: c.departed_at.slice(0, 10), idle_hours: 0,
        state: "departed_ballast",
        basis: `ais_inferred: departed ${c.port} in ballast (draught evidence) bound for ${destination} — open-on-arrival candidate, never a heard position`,
      });
    } else if (marker) {
      // the PHRYGIA case: left port (in ballast or not — corridor evidence
      // irrelevant per X14.2b) broadcasting "TO ORDER": no readable
      // destination EXISTS, and that absence is the signal
      openings.push({
        imo: c.imo, open_port: null, open_date: c.departed_at.slice(0, 10), idle_hours: 0,
        state: "open_signal",
        open_marker: marker,
        basis: `ais_inferred: departed ${c.port} broadcasting "${marker}" — self-declared open (X14.2b); no destination by design, willingness unknown, availability self-declared, never a heard position`,
      });
    }
  }
  return openings.sort((a, b) => a.imo - b.imo);
}
