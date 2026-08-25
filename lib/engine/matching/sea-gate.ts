/**
 * X49.1 — the sea feasibility gate's arithmetic and doctrine (TIRYANDAFIL,
 * 2026-08-13). The live defect: she was cited to brokers as a fit for a
 * Tuapse barley stem while sitting laden in Chittagong — great-circle
 * Tuapse→Chittagong is 2,913 nm (straight across India, Iran and Turkey);
 * by sea via Suez it is 5,286 nm, ETA ~6 Sep on a SPOT cargo. 87 of 189
 * "willing" hulls were understated by >400 nm, 29 optimistic by 7–12 days.
 *
 * Great-circle ≤ sea distance, always — so the great-circle CAPTURE circle
 * and the fold's nearest-first ORDERING are sound over-approximations (they
 * can only over-capture) and are left alone. What this module serves is the
 * correction layer the lane never had at the two points that were lying:
 *
 *   1. the feasibility VERDICT — ETA from her free position (the X40
 *      likely-open origin: her discharge port when laden, her fix when
 *      idle) to the load port over the PERMANENT sea_route_cache, read
 *      CACHE-ONLY at price time (X44.13b: price never fetches; the enrich
 *      phase's prefetch buys exactly these legs), gated against the
 *      cancelling — stated, or X49.3-synthesized, the source named on every
 *      verdict;
 *   2. the ETA surface — the sea-routed ETA is the ONLY ETA that may appear
 *      in a composed message. A candidate without a cache row gets NO ETA
 *      (the date is omitted, named), never a great-circle number. The
 *      corridor-factor fallback below feeds the VERDICT only, labelled
 *      assumed.
 *
 * The internal grid's routeBetween stays the first-line answer where it is
 * the instrument already trusted (calibrated ±7% against the vendor); this
 * gate is the authority wherever the two disagree.
 *
 * Engine code: deterministic, no model calls (the X43.6 tripwire).
 */

import { greatCircleNm } from "@/lib/engine/routing/geodesy";

const DAY_MS = 86_400_000;

/** The funnel's own ballast-leg buffer (MatchOptions.buffer_days default) —
 *  the sea ETA keeps parity with the first-line verdict it corrects. */
export const SEA_GATE_BUFFER_D = 1;

/** X49.1 fallback — vendor dark / cache miss. The verdict's distance is then
 *  great-circle × THIS factor, labelled assumed — never a bare great-circle
 *  presented as sea. Basis: open-water sea/great-circle ratios in this
 *  codebase run ≈1.03–1.2 (Orlivka→Latakia 1,116 nm sea vs ≈1,050 nm
 *  straight); chokepoint-forced detours run far higher (Chittagong→Tuapse
 *  5,286/2,913 = 1.81). 1.3 errs toward OVERSTATING the distance — the
 *  gate's safe direction (an overstated ETA can only drop a hull the desk
 *  re-checks; an understated one is the TIRYANDAFIL lie) — without taxing
 *  every short hop as a canal detour. Desk-tunable doctrine constant. */
export const GC_TO_SEA_CORRIDOR_FACTOR = 1.3;

/** [latMin, latMax, lonMin, lonMax] — deliberately coarse corridor boxes;
 *  they classify, they are not a geography engine (the PORT_RANGES
 *  convention). */
export type CorridorBox = [number, number, number, number];

const inBox = (lat: number, lon: number, b: CorridorBox): boolean =>
  lat >= b[0] && lat <= b[1] && lon >= b[2] && lon <= b[3];

export interface ChokepointToll {
  key: string;
  label: string;
  /** time toll in days, charged once when the route crosses */
  days: number;
  /** the strait's own box — a cached route's waypoint inside it = the route
   *  transits (FIRM detection; the vendor's waypoints ride the cache row) */
  box: CorridorBox;
  /** the two sea-sides for the CONSERVATIVE corridor fallback when no
   *  waypoints are stored: one end provably in side A and the other in
   *  side B → the toll is charged (assumed, named). An end outside every
   *  box is UNCLASSIFIED and charges nothing here — the fallback is a
   *  named heuristic, and the verdict's basis says when tolls were not
   *  assessable. */
  sides: { a: CorridorBox[]; b: CorridorBox[] };
}

/** X49.1 — chokepoint time tolls, desk-tunable doctrine (SOW: Suez ~1 d
 *  convoy, Bosphorus queue, Kerch). Small, named, and deliberately few: a
 *  toll exists for the straits whose queue is a day-class delay, not a
 *  per-mile slowdown. */
export const CHOKEPOINT_TOLLS: ChokepointToll[] = [
  {
    key: "suez",
    label: "Suez convoy",
    days: 1.0, // SOW X49.1: "Suez ~1d convoy" — southbound/northbound convoy staging
    box: [29.9, 31.4, 32.2, 32.7], // Port Said → Gulf of Suez
    sides: {
      // Mediterranean, the Black Sea, and N Europe/Baltic…
      a: [[30.5, 46.0, -6.0, 36.2], [40.9, 47.4, 27.3, 41.8], [46.0, 72.0, -32.0, 31.0]],
      // …vs the Red Sea and the Indian Ocean beyond it
      b: [[-40.0, 30.4, 32.8, 180.0]],
    },
  },
  {
    key: "bosphorus",
    label: "Bosphorus queue",
    days: 0.5, // SOW X49.1: "Bosphorus queue" — the Istanbul strait's transit staging
    box: [40.95, 41.3, 28.9, 29.4],
    sides: {
      a: [[40.9, 47.4, 27.3, 41.8]], // the Black Sea
      b: [[30.5, 40.9, -6.0, 36.5]], // Marmara and the Mediterranean beyond
    },
  },
  {
    key: "kerch",
    label: "Kerch strait",
    days: 0.5, // SOW X49.1: "Kerch" — strait transit + queue into the Sea of Azov
    box: [45.2, 45.6, 36.3, 36.9],
    sides: {
      a: [[45.6, 47.6, 34.5, 39.5]], // the Sea of Azov
      b: [[40.9, 45.2, 27.3, 41.8]], // the open Black Sea
    },
  },
];

/** One tolled crossing, keyed — X49.2's isochrone walk consumes this shape
 *  (the per-edge tolls it spends the budget on, and the via-chokepoint
 *  provenance the basin entries carry). */
export interface ChokepointCrossing {
  key: string;
  label: string;
  days: number;
  /** firm = a cached waypoint inside the strait's box; corridor = the
   *  conservative sides-straddle fallback (assumed, named) */
  detection: "waypoints" | "corridor";
}

/** The crossings over a route, keyed. Waypoints are the vendor's [lon, lat]
 *  pairs as stored on the cache row (firm); the corridor fallback fires only
 *  when no waypoints were stored and both ends carry coordinates. */
export function chokepointCrossings(
  from: { lat: number; lon: number } | null,
  to: { lat: number; lon: number } | null,
  waypoints: [number, number][] | null,
): ChokepointCrossing[] {
  const out: ChokepointCrossing[] = [];
  for (const t of CHOKEPOINT_TOLLS) {
    let crossed: "waypoints" | "corridor" | null = null;
    if (waypoints != null && waypoints.length > 0) {
      if (waypoints.some(([lon, lat]) => inBox(lat, lon, t.box))) crossed = "waypoints";
    } else if (from != null && to != null) {
      const inA = (p: { lat: number; lon: number }) => t.sides.a.some((b) => inBox(p.lat, p.lon, b));
      const inB = (p: { lat: number; lon: number }) => t.sides.b.some((b) => inBox(p.lat, p.lon, b));
      if ((inA(from) && inB(to)) || (inB(from) && inA(to))) crossed = "corridor";
    }
    if (crossed != null) out.push({ key: t.key, label: t.label, days: t.days, detection: crossed });
  }
  return out;
}

/** The toll over a route, with each crossing named. */
export function chokepointTollDays(
  from: { lat: number; lon: number } | null,
  to: { lat: number; lon: number } | null,
  waypoints: [number, number][] | null,
): { days: number; notes: string[] } {
  const crossings = chokepointCrossings(from, to, waypoints);
  return {
    days: crossings.reduce((s, c) => s + c.days, 0),
    notes: crossings.map((c) =>
      c.detection === "waypoints"
        ? `${c.label} +${c.days} d`
        : `${c.label} +${c.days} d (assumed — no waypoint detail on the leg; the corridor check straddles ${c.key})`),
  };
}

/** The answer the lane's cache-only read returns (the enrich phase's
 *  prefetch bought the leg; a null is a MISS, never a fetch). */
export interface SeaGateLeg {
  nm: number;
  basis: string;
  waypoints?: [number, number][] | null;
}

export type SeaGateSource = "sea_cache" | "assumed_corridor" | "unverifiable";

export interface SeaGateVerdict {
  /** arrival at the load port, ms — the gate tests this against the
   *  cancelling; null when nothing could time her */
  etaMs: number | null;
  /** ISO day — set ONLY when the answer is cache-sourced: this is the sole
   *  ETA that may reach a composed message (X49.1) */
  etaIso: string | null;
  source: SeaGateSource;
  /** the distance the verdict used (the corridor estimate when assumed) */
  seaNm: number | null;
  tollDays: number;
  /** the legible line — candidate flags and drop reasons quote it verbatim */
  basis: string;
}

/** "6 Sep" — the drop-reason date shape the X49 acceptance names ("sea ETA
 *  ~6 Sep vs synthesized cancelling 22 Aug"). UTC, no year: the reason also
 *  carries the ISO dates where precision matters. */
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function fmtDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]}`;
}

export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** golden-QA loop 7 (2026-08-25, the live autopsy of run bc4560f0 —
 *  Novo→Bizerte wheat SPOT): what a past-cancelling verdict MEANS depends
 *  on the cancelling's PROVENANCE (the X49.3 ladder's cancellingSource,
 *  threaded in from the lane — never recomputed differently):
 *
 *    stated      → she cannot make the stem: the hard drop stands (X49.1);
 *    synthesized → a SPOT/prompt doctrine window ("try vessels dates")
 *                  bends to the tonnage: the past-window hull SURVIVES as a
 *                  flagged candidate, demoted below every in-window
 *                  candidate on the board, and the would-have-dropped entry
 *                  rides the run's dropped ledger with soft: true (QA loop
 *                  5's visible drops keep the truth);
 *    inert (null) → no cancelling exists at all — the gate counts itself
 *                  (gates_inert) and drops nobody, unchanged.
 *
 *  The live defect the rule answers: REK GRACE hard-dropped at laycan
 *  missing the INFERRED cancelling by ONE day; MJ MASSA / DS MYKONOS /
 *  ASTORIA hard-dropped at sea_feasibility on an ASSUMED corridor (the
 *  cache dark for their legs) vs the synthesized cancelling. On a stated
 *  cancelling both drops were correct; on a synthesized one the gate was
 *  lying. ONE doctrine home — the funnel's laycan stage and the lane's sea
 *  gate both read this. */
export type CancellingGate = "drop" | "soft";
export function cancellingGateFor(source: "stated" | "synthesized" | null): CancellingGate {
  return source === "synthesized" ? "soft" : "drop";
}

/**
 * One hull's sea verdict. Pure: the caller did the cache read (cacheOnly —
 * a null `leg` is a MISS, never a fetch) and hands the answer in. ETA =
 * free date + nm/(speed×24) + buffer + chokepoint tolls. On a miss the
 * corridor-factor fallback times the VERDICT (assumed, named) but stamps NO
 * etaIso — the message surface stays empty rather than quoting a
 * great-circle-derived date.
 */
export function seaGateVerdict(input: {
  openFromMs: number;
  /** origin coords when held — the corridor fallback and the great-circle
   *  base need them; a code-only origin still gates on a cache hit */
  origin: { lat: number; lon: number } | null;
  originLabel: string;
  pol: { lat: number; lon: number } | null;
  polLabel: string;
  leg: SeaGateLeg | null;
  speedKn: number;
  bufferDays?: number;
}): SeaGateVerdict {
  const buffer = input.bufferDays ?? SEA_GATE_BUFFER_D;
  if (input.leg != null) {
    const tolls = chokepointTollDays(input.origin, input.pol, input.leg.waypoints ?? null);
    const days = input.leg.nm / (input.speedKn * 24) + buffer + tolls.days;
    const etaMs = input.openFromMs + days * DAY_MS;
    return {
      etaMs,
      etaIso: isoDay(etaMs),
      source: "sea_cache",
      seaNm: input.leg.nm,
      tollDays: tolls.days,
      basis:
        `${Math.round(input.leg.nm).toLocaleString()} sea-nm ${input.originLabel}→${input.polLabel} ` +
        `(${input.leg.basis}) at ${input.speedKn} kn + ${buffer} d buffer` +
        (tollDaysNote(tolls.days, tolls.notes)) +
        ` — ${days.toFixed(1)} d from her free date`,
    };
  }
  if (input.origin != null && input.pol != null) {
    const gc = greatCircleNm([input.origin.lat, input.origin.lon], [input.pol.lat, input.pol.lon]);
    const assumedNm = gc * GC_TO_SEA_CORRIDOR_FACTOR;
    const tolls = chokepointTollDays(input.origin, input.pol, null);
    const days = assumedNm / (input.speedKn * 24) + buffer + tolls.days;
    const etaMs = input.openFromMs + days * DAY_MS;
    return {
      etaMs,
      etaIso: null, // X49.1: no cache row → NO ETA in any composed message — omitted, named
      source: "assumed_corridor",
      seaNm: assumedNm,
      tollDays: tolls.days,
      basis:
        `no sea-route row for ${input.originLabel}→${input.polLabel} — the verdict runs on an ASSUMED ` +
        `${Math.round(assumedNm).toLocaleString()} nm (great-circle ${Math.round(gc).toLocaleString()} × ${GC_TO_SEA_CORRIDOR_FACTOR} corridor factor — ` +
        `assumed, never presented as sea; the enrich phase's prefetch buys this leg) at ${input.speedKn} kn + ${buffer} d buffer` +
        (tollDaysNote(tolls.days, tolls.notes)) +
        `; no ETA is quoted for her (the date is omitted, named — X49.1)`,
    };
  }
  return {
    etaMs: null,
    etaIso: null,
    source: "unverifiable",
    seaNm: null,
    tollDays: 0,
    basis:
      `no sea-route row for ${input.originLabel}→${input.polLabel} and no coordinates for a corridor estimate — ` +
      `the sea gate cannot time her (named; never a bare great-circle presented as sea, X49.1); no ETA is quoted`,
  };
}

function tollDaysNote(days: number, notes: string[]): string {
  return days > 0 ? ` + chokepoint toll ${days.toFixed(1)} d (${notes.join("; ")})` : "";
}
