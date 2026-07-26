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

export function inferOpeningsFromPortCalls(
  calls: readonly PortCallLike[],
  minDwellH: number = AIS_INFERENCE_MIN_DWELL_H,
): InferredOpening[] {
  const latestByImo = new Map<number, PortCallLike>();
  for (const c of calls) {
    const cur = latestByImo.get(c.imo);
    if (!cur || c.last_seen_at > cur.last_seen_at) latestByImo.set(c.imo, c);
  }

  const openings: InferredOpening[] = [];
  for (const c of latestByImo.values()) {
    if (c.departed_at != null) continue; // gone to sea — where it opens next is not ours to guess
    const dwellH = (Date.parse(c.last_seen_at) - Date.parse(c.first_seen_at)) / 3_600_000;
    if (!Number.isFinite(dwellH) || dwellH < minDwellH) continue;
    openings.push({
      imo: c.imo,
      open_port: c.port,
      open_date: c.last_seen_at.slice(0, 10),
      idle_hours: Math.round(dwellH),
      basis: `ais_inferred: stationary/idle at ${c.port} for ${Math.round(dwellH)}h as of ${c.last_seen_at.slice(0, 10)} — never a heard position`,
    });
  }
  return openings.sort((a, b) => a.imo - b.imo);
}
