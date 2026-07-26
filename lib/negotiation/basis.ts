/**
 * Rate basis (Voyage-Estimator-Spec §2.6a) — parsed deterministically.
 *
 * A "TC rate" is not one thing. The same ship on the same lane is quoted on
 * fronthaul, backhaul, round-voyage and period bases that differ by THOUSANDS
 * of $/day, and APS vs DOP shifts the effective rate by the entire ballast
 * cost. "14.5" means nothing until you know which of those it is.
 *
 * Two rules follow, and both are absolute:
 *
 *  1. A rate whose basis cannot be established is BASIS-UNKNOWN and never
 *     aggregates into a market cell. An unknown-basis rate in the index is
 *     poison — it silently drags the cell toward a number that describes a
 *     different market, and nothing downstream can tell afterwards.
 *
 *  2. Cross-basis comparison happens ONLY through the engine, which converts by
 *     modelling the repositioning leg and labels the conversion. Never a silent
 *     unit mix.
 *
 * This module is the glossary, and it is deterministic on purpose: market
 * shorthand is a closed vocabulary that desks have used unchanged for decades,
 * so a lookup table is both faster and more auditable than asking a model. The
 * model's job downstream is to handle what the table genuinely cannot.
 */

export type TripType =
  /** Explicitly a fronthaul — the laden direction of the trade. */
  | "fronthaul"
  /** A trip out with no direction stated. NOT interchangeable with fronthaul. */
  | "trip_out"
  | "backhaul"
  | "round_voyage"
  | "period"
  | "single_voyage";
export type Delivery = "aps" | "dop" | "retro";

export interface RateBasis {
  trip_type: TripType | null;
  delivery: Delivery | null;
  /** Free text as heard: "spore-japan", "skaw-passero". */
  redelivery_range: string | null;
  /** Where the vessel is delivered, when stated. */
  delivery_position: string | null;
}

export interface BasisParse {
  basis: RateBasis;
  /** True only when enough of the basis is known to aggregate the rate. */
  known: boolean;
  /** What is missing, in plain words, when it is not known. */
  gap: string | null;
  /** The shorthand tokens that decided it — shown to the desk, one-tap correctable. */
  matched: string[];
}

/**
 * Market shorthand → trip type. Longest phrases first so "trip out" wins over
 * "trip", and word boundaries so "rv" never matches inside "arrival".
 */
const TRIP_PATTERNS: [RegExp, TripType, string][] = [
  [/\bround\s*voyage\b|\brnd\s*voy\b|\brv\b|\br\/v\b/i, "round_voyage", "rv"],
  // A 19k fronthaul and a 14k directionless trip-out are different markets;
  // mapping both to "trip_out" gave them the same basisKey and pooled them.
  [/\bfront\s*haul\b|\bfhaul\b|\bf\/h\b|\bfh\b/i, "fronthaul", "fronthaul"],
  [/\bback\s*haul\b|\bbhaul\b|\bb\/h\b|\bbh\b/i, "backhaul", "backhaul"],
  [/\btrip\s*out\b|\bt\/o\b|\btct\b|\btrip\s*charter\b/i, "trip_out", "trip out"],
  // "12 yrs old", "blt 2015", "3 months since drydock" are SHIP DESCRIPTIONS, not
  // charter periods — and because matching is earliest-in-text they used to beat
  // the real basis stated later in the same line ("...12 yrs old, ... trip out at
  // 15k" parsed as period). A duration only means a period charter when it is
  // attached to period vocabulary.
  [/\bperiod\b|\b(?:for|abt|about)\s+\d+\s*-?\s*\d*\s*(?:months?|mos|yrs?|years?)\b|\b\d+\s*-?\s*\d*\s*(?:months?|mos)\s+(?:charter|period|tc)\b/i, "period", "period"],
  // `\bvc\b` alone fired on "vc gas carrier enquiry"; require voyage vocabulary.
  [/\bvoyage\s*charter\b|\bv\/c\b|\bper\s*mt\b|\busd\s*\/\s*mt\b/i, "single_voyage", "voyage"],
  [/\btrip\b/i, "trip_out", "trip"],
];

const DELIVERY_PATTERNS: [RegExp, Delivery, string][] = [
  [/\baps\b|\barrival\s*pilot\s*station\b/i, "aps", "aps"],
  [/\bdop\b|\bdropping\s*(outward\s*)?pilot\b/i, "dop", "dop"],
  [/\bretro(active)?\b/i, "retro", "retro"],
];

/** "redel spore-japan", "redelivery Skaw-Passero", "redel PMO". */
const REDELIVERY_RE =
  /\bredel(?:ivery)?\s+([a-z][a-z\s\-–/.']{1,40}?)(?=[,.;]|\s+(?:at|for|abt|about|basis|bss|$)|$)/i;

/** "dely Singapore", "delivery Gibraltar". */
const DELIVERY_POS_RE =
  /\bdel(?:y|ivery)?\s+(?!pilot)([a-z][a-z\s\-–/.']{1,40}?)(?=[,.;]|\s+(?:redel|for|abt|about|basis|bss|$)|$)/i;

const clean = (s: string): string => s.trim().replace(/\s+/g, " ").replace(/[.,;]+$/, "");

/**
 * A term the message explicitly rules out.
 *
 * The negator is rarely adjacent to the term in real messages — "not A round
 * voyage", "we do NOT WANT rv", "NO LONGER rv", "RATHER THAN A round voyage".
 * Requiring adjacency missed every one of those, and the consequence was not a
 * missing basis but a CONFIDENTLY WRONG one: "not a round voyage - trip out
 * only" parsed as round_voyage, compared clean against a round-voyage cell, and
 * returned verdict "strong" with an empty gap list.
 *
 * So the negator may sit up to a few filler words back. Filler is deliberately
 * restricted to articles/determiners and a short verb set, so "rv is not what
 * we want, trip out" does not wrongly negate a term that precedes the negator.
 */
const NEGATION_BEFORE =
  /\b(?:not|non-?|isn'?t|aren'?t|won'?t|don'?t|doesn'?t|excl(?:uding)?|no|never|rather\s+than|instead\s+of)\s+(?:(?:a|an|the|any|longer|want|wants|wanting|looking\s+for|doing|for|it)\s+){0,3}$/i;

/** How far back to look. Long enough for "do not want a " / "rather than the ". */
const NEGATION_WINDOW = 40;

/**
 * First match by POSITION IN THE TEXT, skipping terms the message negates.
 *
 * Two failure modes this closes, both of which put a rate in the wrong market:
 *
 *  - Pattern-list order. "not aps, dop" resolved to APS purely because APS is
 *    listed first, reading back a term the desk had just ruled out.
 *  - Negation. Earliest-in-text alone still reads "not aps, dop" as APS, because
 *    APS genuinely occurs first — the word before it is what changes its meaning.
 *
 * Ties break on list order, which is ordered most-specific-first so "trip out"
 * beats bare "trip".
 */
function firstInText<T>(
  text: string,
  patterns: [RegExp, T, string][],
): { value: T; label: string; others: string[] } | null {
  const hits: { value: T; label: string; at: number }[] = [];
  for (const [re, value, label] of patterns) {
    // Scan every occurrence: the first may be negated while a later one stands.
    const global = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(global)) {
      const before = text.slice(Math.max(0, m.index - NEGATION_WINDOW), m.index);
      if (NEGATION_BEFORE.test(before)) continue;
      hits.push({ value, label, at: m.index });
      break;
    }
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => a.at - b.at);
  const distinct = [...new Set(hits.map((h) => h.value))];
  return {
    value: hits[0].value,
    label: hits[0].label,
    // Every OTHER distinct reading present in the message. A quote sheet saying
    // "14.5 rv / 16 t/o" prices both sides, and picking the earlier one by
    // position would tag a 16k fronthaul as a round voyage.
    others: distinct.length > 1 ? hits.filter((h) => h.value !== hits[0].value).map((h) => h.label) : [],
  };
}

/**
 * Parse the basis out of a quote as written.
 *
 * `known` deliberately requires the TRIP TYPE. Delivery terms shift a rate;
 * trip type changes which market it belongs to, so a rate with delivery but no
 * trip type still cannot be pooled with anything. Delivery being absent is
 * recorded as a gap on an otherwise-usable rate rather than sinking it.
 *
 * THE TEXT OUTRANKS THE HINT. A hint fills gaps the message left; it never
 * overwrites something the message said. The hint's usual source is a model
 * reading of the same text (see pipeline/hot-path), and a model that decides
 * "rv" over an explicit "trip out" must not be able to move the rate into a
 * different market.
 */
export function parseRateBasis(text: string, hint?: Partial<RateBasis>): BasisParse {
  const matched: string[] = [];

  const tripHit = firstInText(text, TRIP_PATTERNS);
  if (tripHit) matched.push(tripHit.label);
  const ambiguousTrip = tripHit?.others ?? [];
  const trip: TripType | null = tripHit?.value ?? hint?.trip_type ?? null;
  // A basis established only by the HINT is not established. The hint's usual
  // source is a model reading of this same text, and letting a model guess
  // promote a basis-unknown rate into a market cell is exactly what rule 1
  // forbids — with `matched` empty, the desk would have nothing to correct.
  const tripFromText = tripHit !== null;

  const deliveryHit = firstInText(text, DELIVERY_PATTERNS);
  if (deliveryHit) matched.push(deliveryHit.label);
  const delivery: Delivery | null = deliveryHit?.value ?? hint?.delivery ?? null;

  const redelMatch = REDELIVERY_RE.exec(text);
  const redelivery_range = redelMatch ? clean(redelMatch[1]) : hint?.redelivery_range ?? null;
  if (redelMatch) matched.push(`redel ${clean(redelMatch[1])}`);

  const delyMatch = DELIVERY_POS_RE.exec(text);
  const delivery_position = delyMatch ? clean(delyMatch[1]) : hint?.delivery_position ?? null;

  const basis: RateBasis = { trip_type: trip, delivery, redelivery_range, delivery_position };

  const gaps: string[] = [];
  if (!trip) gaps.push("trip type (rv / trip out / backhaul / period)");
  if (trip && !tripFromText) {
    gaps.push(`trip type supplied as a hint, not stated in the message — not aggregatable`);
  }
  if (ambiguousTrip.length > 0) {
    gaps.push(
      `more than one trip type stated (${[tripHit!.label, ...ambiguousTrip].join(", ")}) — ` +
      `which rate is on which basis?`,
    );
  }
  // Delivery only matters for time-charter bases; a voyage rate per mt has none.
  if (!delivery && trip !== null && trip !== "single_voyage") gaps.push("delivery terms (aps / dop)");

  return {
    basis,
    // Trip type is the aggregation key, and it must come from the TEXT and be
    // unambiguous. Anything else describes an unknown market and must not pool.
    known: tripFromText && ambiguousTrip.length === 0,
    gap: gaps.length > 0 ? `unresolved: ${gaps.join("; ")}` : null,
    matched,
  };
}

/** Two rates are comparable only on an identical basis — otherwise, via the engine. */
export function sameBasis(a: RateBasis, b: RateBasis): boolean {
  return a.trip_type === b.trip_type && a.delivery === b.delivery;
}

/** Stable key for cell aggregation. Null when the rate must not be aggregated. */
export function basisKey(basis: RateBasis): string | null {
  if (!basis.trip_type) return null;
  return `${basis.trip_type}|${basis.delivery ?? "delivery_unknown"}`;
}

/** Human phrasing for the declared-inference line the answer must carry. */
export function describeBasis(basis: RateBasis): string {
  const parts: string[] = [];
  if (basis.trip_type) {
    parts.push({
      fronthaul: "fronthaul", trip_out: "trip out", backhaul: "backhaul",
      round_voyage: "round voyage", period: "period", single_voyage: "voyage",
    }[basis.trip_type]);
  }
  if (basis.delivery) parts.push(basis.delivery.toUpperCase());
  if (basis.delivery_position) parts.push(`dely ${basis.delivery_position}`);
  if (basis.redelivery_range) parts.push(`redel ${basis.redelivery_range}`);
  return parts.length > 0 ? parts.join(", ") : "basis unstated";
}
