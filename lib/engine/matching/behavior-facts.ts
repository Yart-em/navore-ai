/**
 * X43.4 — the deterministic rungs the behavioural steps were missing.
 *
 * "Dead-reckoning projection from course × speed is added for hulls with no
 * readable destination (new engine helper — PROJECTION IS ARITHMETIC, NOT
 * JUDGMENT)." Same for the rest of this module: every function here computes
 * a fact and names its own uncertainty. The reasoning seat reads these and
 * judges; it never recomputes them (X43.6).
 *
 * Nothing here calls a model — this is lib/engine, and the grep tripwire
 * enforces it.
 */

const R_NM = 3440.065; // earth radius in nautical miles
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** Wrap into (-180, 180] — a projection that crosses the antimeridian must
 *  not come back as 190°E and put her in the wrong ocean. */
export function normalizeLon(lon: number): number {
  const w = Math.round((((lon + 540) % 360) - 180) * 1e5) / 1e5;
  // the interval is HALF-OPEN: 180 is 180, not -180. Geographically the same
  // meridian, but a helper that contradicts its own stated contract is a trap
  // for the next caller who reads the doc and not the arithmetic.
  return w === -180 ? 180 : w;
}

export interface Projection {
  lat: number;
  lon: number;
  /** how far she runs in the projected window */
  distance_nm: number;
  hours: number;
  /** the sentence the verdict quotes — arithmetic, stated */
  basis: string;
}

/**
 * Dead reckoning: where she is in `hours` if she holds course and speed.
 *
 * Great-circle forward projection, not a flat-earth offset — at 200+ nm the
 * difference is real, and a projected open position feeds a laycan judgment.
 * Returns null when the inputs cannot support a projection, rather than
 * projecting from a zero: a stopped ship has no heading worth extrapolating.
 */
export function projectPosition(args: {
  lat: number; lon: number; course_deg: number | null | undefined; speed_kn: number | null | undefined; hours: number;
}): Projection | null {
  const { lat, lon, hours } = args;
  const speed = args.speed_kn ?? 0;
  const course = args.course_deg;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (course == null || !Number.isFinite(course)) return null;
  // Under 1 knot she is not making way — a course over ground at anchor is
  // noise (swinging on the hook), and projecting it invents a voyage.
  if (!(speed >= 1)) return null;
  if (!(hours > 0)) return null;

  const d = speed * hours;                 // nm
  const δ = d / R_NM;                      // angular distance
  const θ = rad(course);
  const φ1 = rad(lat), λ1 = rad(lon);
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return {
    lat: Math.round(deg(φ2) * 1e5) / 1e5,
    lon: normalizeLon(deg(λ2)),
    distance_nm: Math.round(d * 10) / 10,
    basis: `dead reckoning: ${speed} kn on ${Math.round(course)}° for ${hours} h = ${Math.round(d)} nm — a projection from course and speed, not a declared destination`,
    hours,
  };
}

/** X14.2a middle rung. `indeterminate` is NOT `unknown`: unknown means no
 *  reading at all; indeterminate means the reading exists and genuinely
 *  supports more than one story, and the alternatives are named. */
export type ThreeWayTrim = "laden" | "ballast" | "indeterminate" | "unknown";

export interface TrimReading {
  trim: ThreeWayTrim;
  basis: string;
  /** populated for `indeterminate` — what else this draught could mean */
  alternatives: string[];
  /** the fraction of her summer marks the draught represents, when computable */
  ratio: number | null;
}

/**
 * The three-way split. The dead zone between clearly-ballast and clearly-laden
 * is where part cargoes, high-density stems and light-ballast passages all
 * live, and calling it either way is the guess X14.2a forbids.
 */
export function threeWayTrim(args: {
  draught_m: number | null | undefined;
  summer_draft_m: number | null | undefined;
  /** below this fraction of summer marks she is in ballast */
  ballast_max?: number;
  /** at or above this fraction she is laden */
  laden_min?: number;
}): TrimReading {
  const d = args.draught_m;
  const s = args.summer_draft_m;
  const ballastMax = args.ballast_max ?? 0.60;
  const ladenMin = args.laden_min ?? 0.85;
  if (d == null || !(d > 0) || s == null || !(s > 0)) {
    return {
      trim: "unknown", ratio: null, alternatives: [],
      basis: d == null || !(d > 0)
        ? "no draught reading — trim UNKNOWN (absence of a reading is not evidence of ballast)"
        : "no summer draft on file — the draught cannot be read against her marks",
    };
  }
  const ratio = Math.round((d / s) * 1000) / 1000;
  if (ratio < ballastMax) {
    return { trim: "ballast", ratio, alternatives: [], basis: `draught ${d} m is ${(ratio * 100).toFixed(0)}% of her ${s} m summer marks — in ballast` };
  }
  if (ratio >= ladenMin) {
    return { trim: "laden", ratio, alternatives: [], basis: `draught ${d} m is ${(ratio * 100).toFixed(0)}% of her ${s} m summer marks — laden` };
  }
  return {
    trim: "indeterminate", ratio,
    basis: `draught ${d} m is ${(ratio * 100).toFixed(0)}% of her ${s} m summer marks — between the ${(ballastMax * 100).toFixed(0)}% ballast and ${(ladenMin * 100).toFixed(0)}% laden bands; INDETERMINATE, not a guess either way`,
    alternatives: [
      "a part cargo — loaded, but not to her marks",
      "a high-density stem that fills her deadweight before her draught",
      "part-discharged, or part-loaded and still working",
      "heavy ballast for a weather passage",
    ],
  };
}

/**
 * Draught trend as a discharging signal. A falling draught over a stationary
 * window is cargo leaving the ship — the one reading that separates "arrived
 * laden and is discharging" from "sitting laden, waiting".
 */
export function draughtTrend(readings: { draught_m: number | null; at: string }[]): {
  direction: "falling" | "rising" | "flat" | "unreadable";
  delta_m: number | null;
  basis: string;
} {
  const pts = readings
    .filter((r): r is { draught_m: number; at: string } => typeof r.draught_m === "number" && r.draught_m > 0)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (pts.length < 2) {
    return { direction: "unreadable", delta_m: null, basis: `only ${pts.length} draught reading(s) — a trend needs two; unreadable, never assumed flat` };
  }
  const delta = Math.round((pts[pts.length - 1].draught_m - pts[0].draught_m) * 100) / 100;
  const span = `${pts[0].at.slice(0, 10)}→${pts[pts.length - 1].at.slice(0, 10)}`;
  if (delta <= -0.3) return { direction: "falling", delta_m: delta, basis: `draught fell ${Math.abs(delta)} m (${span}) — cargo leaving the ship: she is DISCHARGING` };
  if (delta >= 0.3) return { direction: "rising", delta_m: delta, basis: `draught rose ${delta} m (${span}) — she is LOADING` };
  return { direction: "flat", delta_m: delta, basis: `draught moved ${delta} m (${span}) — flat within reading noise; no loading or discharging signal` };
}

/**
 * River-leg direction. On a river a position pair says nothing about
 * employment until you know which way she is going: downriver from a loading
 * berth is a laden departure, upriver is a ballast approach. Resolved by
 * distance-from-mouth, which is the only thing a coordinate pair can honestly
 * support.
 */
export function riverLegDirection(args: {
  from: { lat: number; lon: number };
  to: { lat: number; lon: number };
  /** the river mouth / seaward reference */
  mouth: { lat: number; lon: number };
}): { direction: "downriver" | "upriver" | "indeterminate"; delta_nm: number; basis: string } {
  const dFrom = greatCircle(args.from, args.mouth);
  const dTo = greatCircle(args.to, args.mouth);
  const delta = Math.round((dFrom - dTo) * 10) / 10;
  if (Math.abs(delta) < 2) {
    return { direction: "indeterminate", delta_nm: delta, basis: `both fixes sit within 2 nm of the same distance from the mouth (${dFrom.toFixed(1)} vs ${dTo.toFixed(1)} nm) — the leg direction is INDETERMINATE` };
  }
  return delta > 0
    ? { direction: "downriver", delta_nm: delta, basis: `moved ${delta} nm CLOSER to the mouth (${dFrom.toFixed(1)}→${dTo.toFixed(1)} nm) — downriver, seaward` }
    : { direction: "upriver", delta_nm: delta, basis: `moved ${Math.abs(delta)} nm FURTHER from the mouth (${dFrom.toFixed(1)}→${dTo.toFixed(1)} nm) — upriver` };
}

function greatCircle(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const φ1 = rad(a.lat), φ2 = rad(b.lat);
  const Δφ = rad(b.lat - a.lat), Δλ = rad(b.lon - a.lon);
  const h = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * X14.2a's per-row caveat, made a fact rather than a footnote: a hull that
 * BALLASTED INTO an area may already be fixed — AIS cannot see fixtures.
 * A hull that DISCHARGED in the area is genuinely open.
 */
export function openness(args: {
  trim: ThreeWayTrim;
  discharged_here: boolean;
  ballasted_in: boolean;
}): { tier: "prime" | "possible" | "unknown"; caveat: string | null; basis: string } {
  if (args.discharged_here) {
    return { tier: "prime", caveat: null, basis: "she DISCHARGED in this area — genuinely open, the strongest open signal AIS can give" };
  }
  if (args.ballasted_in) {
    return {
      tier: "possible",
      caveat: "may already be fixed — AIS cannot see fixtures; only the mailbox or a reply confirms open",
      basis: "she BALLASTED INTO this area, which usually means she is going somewhere to load — and that loading may already be fixed",
    };
  }
  return { tier: "unknown", caveat: null, basis: `no discharge call and no inbound ballast leg on file — her openness is not established by position alone (trim: ${args.trim})` };
}
