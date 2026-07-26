/**
 * Leverage read — who actually has the stronger hand, and by how much.
 *
 * NO LLM. Leverage is an arithmetic question about alternatives and clocks, and
 * a model asked "who has leverage here?" will produce confident prose from the
 * tone of the last message. What matters is: how many other ships can do this
 * cargo, how many days until the laycan is unworkable, how this counterparty
 * has behaved before, and where the cell has moved. Those are all numbers.
 *
 * Every factor carries its own evidence count. A factor with no evidence is
 * emitted as `unknown` and contributes NOTHING to the score, rather than
 * defaulting to neutral — a defaulted neutral is indistinguishable from a
 * measured neutral once it reaches the desk, and the two mean opposite things.
 */

import { resolveSide } from "./seat";

export type Direction = "us" | "counterparty" | "neutral";

export interface LeverageFactor {
  id: string;
  label: string;
  direction: Direction;
  /** 0-1. Zero when unknown, and `known` says which zero this is. */
  magnitude: number;
  known: boolean;
  evidence: string;
}

export interface LeverageRead {
  /** −1 (counterparty holds it) … +1 (we hold it). Null when nothing is known. */
  score: number | null;
  factors: LeverageFactor[];
  /** Factors that could not be established — the honest shape of the read. */
  unknown: string[];
  summary: string;
}

export interface LeverageInputs {
  /** Candidate ships that can serve this cargo (from the matching funnel). */
  alternatives_count: number | null;
  /** Days until the laycan cancels. Negative means already past. */
  days_to_laycan: number | null;
  /** Cargoes competing for this ship, when we are on the tonnage side. */
  competing_cargoes: number | null;
  /** Cell movement over the last week, as a fraction (+0.04 = up 4%). */
  cell_move_1w: number | null;
  /** From relationship notes; null when the sample is too thin to use. */
  counterparty_concession_rate: number | null;
  counterparty_reply_median_hours: number | null;
  acting_for: "charterer" | "owner" | "operator" | string | null;
}

/** Alternatives above this are "plenty"; the curve saturates there. */
const ALTERNATIVES_SATURATION = 6;
/** Inside this many days the laycan clock starts costing us. */
const LAYCAN_PRESSURE_DAYS = 10;

const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));

/**
 * Score the hand.
 *
 * Direction is seat-relative throughout: more alternative SHIPS helps whoever
 * is buying transport, more competing CARGOES helps whoever is selling it. The
 * same raw count therefore points opposite ways depending on the chair, which
 * is why every factor is resolved through `acting_for` rather than by sign.
 */
export function readLeverage(input: LeverageInputs): LeverageRead {
  const factors: LeverageFactor[] = [];
  // Resolve the seat ONCE, through the shared resolver. Raw string comparison
  // here meant a broker covering charterers scored 0.00 "balanced" on facts
  // that scored +1.00 "we hold it" for the charterer they act for — and the
  // biased score then skewed the counter and the settle in options.ts.
  const side = resolveSide(input.acting_for);
  const chartererSide = side === "cargo";
  const ownerSide = side === "tonnage";
  const directionless = side === null || side === "spread";

  // --- alternatives: ships that could take this cargo -----------------------
  if (input.alternatives_count === null) {
    factors.push(unknownFactor("alternatives", "alternative ships", "no candidate set for this cargo"));
  } else {
    const m = clamp01(input.alternatives_count / ALTERNATIVES_SATURATION);
    factors.push({
      id: "alternatives",
      label: "alternative ships",
      // Options are leverage for the side that is buying transport — and SO IS
      // THEIR ABSENCE, for the other chair.
      //
      // Zero was hard-coded to "counterparty" for both seats, which is right
      // from the charterer's chair (no ships to choose from) and exactly
      // inverted from the owner's (no ships competing for this cargo is the
      // owner's strongest possible hand). An owner facing zero alternatives
      // scored -0.80 — worse than facing one — and that biased read then set
      // the counter and the settle in options.ts.
      direction: directionless
        ? "neutral"
        : input.alternatives_count === 0
          ? (ownerSide ? "us" : "counterparty")
          : (chartererSide ? "us" : "counterparty"),
      magnitude: input.alternatives_count === 0 ? 0.8 : m,
      known: true,
      evidence: `${input.alternatives_count} candidate ship(s) in the funnel`,
    });
  }

  // --- competing cargoes: the mirror, for the tonnage side ------------------
  if (input.competing_cargoes === null) {
    factors.push(unknownFactor("competing_cargoes", "competing cargoes", "no demand count for this ship"));
  } else {
    factors.push({
      id: "competing_cargoes",
      label: "competing cargoes",
      // The exact mirror, and it was inverted at zero the same way: no cargo
      // competing for this ship is the CHARTERER's strongest hand, not the
      // owner's. It was also asymmetric in size — zero alternatives scored 0.8
      // while zero competing cargoes scored 0.0 — so the same market fact
      // counted for one chair and not the other. A mirror that is only a mirror
      // in one direction is not one.
      direction: directionless
        ? "neutral"
        : input.competing_cargoes === 0
          ? (chartererSide ? "us" : "counterparty")
          : (ownerSide ? "us" : "counterparty"),
      magnitude: input.competing_cargoes === 0
        ? 0.8
        : clamp01(input.competing_cargoes / ALTERNATIVES_SATURATION),
      known: true,
      evidence: `${input.competing_cargoes} cargo(es) competing for this ship`,
    });
  }

  // --- the laycan clock -----------------------------------------------------
  if (input.days_to_laycan === null) {
    factors.push(unknownFactor("laycan", "laycan clock", "no laycan on the linked cargo order"));
  } else {
    const pressure = clamp01((LAYCAN_PRESSURE_DAYS - input.days_to_laycan) / LAYCAN_PRESSURE_DAYS);
    factors.push({
      id: "laycan",
      label: "laycan clock",
      // A tightening clock pressures whoever still needs the deal to happen,
      // which is us — time is never on the side of the party with the deadline.
      direction: pressure > 0 ? "counterparty" : "neutral",
      magnitude: pressure,
      known: true,
      evidence:
        input.days_to_laycan < 0
          ? `laycan cancelled ${Math.abs(input.days_to_laycan)} day(s) ago`
          : `${input.days_to_laycan} day(s) to laycan cancelling`,
    });
  }

  // --- where the market has moved ------------------------------------------
  if (input.cell_move_1w === null) {
    factors.push(unknownFactor("cell_move", "market drift", "no usable cell snapshot this week"));
  } else {
    const rising = input.cell_move_1w > 0;
    factors.push({
      id: "cell_move",
      label: "market drift",
      // A rising market strengthens the tonnage side; a falling one the cargo side.
      // A seat with no single direction (operator, unresolvable) gets NO
      // directional drift claim. The old expression made "rising === ownerSide"
      // accidentally true for a falling market on such seats, so they were told
      // the drift favoured them in one direction and was neutral in the other.
      direction: directionless || Math.abs(input.cell_move_1w) < 0.005
        ? "neutral"
        : rising === ownerSide ? "us" : "counterparty",
      magnitude: clamp01(Math.abs(input.cell_move_1w) / 0.08),
      known: true,
      evidence: `cell ${rising ? "up" : "down"} ${(Math.abs(input.cell_move_1w) * 100).toFixed(1)}% w/w`,
    });
  }

  // --- how this counterparty behaves ---------------------------------------
  if (input.counterparty_concession_rate === null) {
    factors.push(unknownFactor(
      "counterparty_behaviour", "counterparty pattern",
      "relationship notes below the sample floor — no behavioural read",
    ));
  } else {
    factors.push({
      id: "counterparty_behaviour",
      label: "counterparty pattern",
      // A counterparty who historically concedes will concede again.
      direction: input.counterparty_concession_rate > 0.02 ? "us" : "counterparty",
      magnitude: clamp01(Math.abs(input.counterparty_concession_rate) / 0.1),
      known: true,
      evidence: `concedes ~${(input.counterparty_concession_rate * 100).toFixed(1)}% per round historically`,
    });
  }

  const known = factors.filter((f) => f.known);
  const unknown = factors.filter((f) => !f.known).map((f) => f.label);

  // Unknown factors are EXCLUDED from the mean rather than counted as neutral:
  // averaging in a zero we never measured drags every read toward "balanced"
  // and makes a thin read look like a considered one.
  const score = known.length === 0
    ? null
    : Math.round(
        (known.reduce((a, f) => a + (f.direction === "us" ? f.magnitude : f.direction === "counterparty" ? -f.magnitude : 0), 0) /
          known.length) * 100,
      ) / 100;

  // A NEUTRAL SCORE HAS TWO CAUSES AND THEY MEAN OPPOSITE THINGS.
  //
  // The same reasoning this file already applies to unknown factors, one level
  // up. An empty matching funnel — no alternative ships AND no competing
  // cargoes, the commonest shape in a quiet week — fires both factors at 0.80
  // in opposite directions and averages to exactly 0.00, which `summarise`
  // then reported as "balanced (2 factor(s) measured)". That reads as a
  // considered neutral off two strong, measured facts, when what actually
  // happened is that two strong facts CONTRADICTED each other. A desk pricing
  // off "balanced" is pricing off a coin that landed on its edge.
  const strong = known.filter((f) => f.magnitude >= 0.5 && f.direction !== "neutral");
  const conflicted =
    score !== null && Math.abs(score) <= 0.15 &&
    strong.some((f) => f.direction === "us") &&
    strong.some((f) => f.direction === "counterparty");

  return {
    score,
    factors,
    unknown,
    summary: summarise(score, known.length, unknown.length, conflicted),
  };
}

function unknownFactor(id: string, label: string, why: string): LeverageFactor {
  return { id, label, direction: "neutral", magnitude: 0, known: false, evidence: why };
}

function summarise(
  score: number | null,
  nKnown: number,
  nUnknown: number,
  conflicted = false,
): string {
  const coverage = `${nKnown} factor(s) measured${nUnknown > 0 ? `, ${nUnknown} unavailable` : ""}`;
  if (score === null) return `No leverage read possible — nothing measurable (${coverage}).`;
  const who = conflicted
    ? "CONTESTED — strong factors point both ways and cancel; this is not a measured balance"
    : score > 0.15 ? "we hold it" : score < -0.15 ? "they hold it" : "balanced";
  return `Leverage ${score > 0 ? "+" : ""}${score.toFixed(2)} — ${who} (${coverage}).`;
}
