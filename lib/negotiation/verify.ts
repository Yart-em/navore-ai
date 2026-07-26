/**
 * Cross-check a heard quote against the finance engine and the market cell.
 *
 * NO LLM. This is the "verify vs engine + market" stage of the negotiation flow
 * (SOW §3.3), and it is the reason a desk can trust the answer: the model never
 * decides whether 14.5 is good, it only explains a verdict that deterministic
 * code produced from a versioned engine run and a dated cell snapshot.
 *
 * Three ways this refuses to answer rather than answer wrongly:
 *
 *  1. BASIS-UNKNOWN quotes are not compared to a cell at all. A round-voyage
 *     number measured against a fronthaul cell is not a small error, it is a
 *     different market — the comparison would look fine and be meaningless.
 *  2. A cell below the corroboration floor or past its freshness horizon yields no market
 *     verdict, with the reason stated, rather than a level quoted from three
 *     stale observations.
 *  3. Every number carries `sourced | assumed`. A breakeven computed from a
 *     defaulted bunker price is not the same object as one computed from a
 *     stemmed price, and the desk needs to see which it got.
 */

import type { RateBasis } from "./basis";
import { basisKey, describeBasis } from "./basis";
import { favourableSign, resolveSide } from "./seat";

export type Flag = "sourced" | "assumed";

export interface Flagged<T> {
  value: T;
  source: Flag;
  note?: string;
}

/** What the engine produced for this voyage, in the units the quote uses. */
export interface EngineAnchor {
  /** Breakeven at the desk's target return — the number the seat argues from. */
  breakeven: Flagged<number>;
  /** TCE the heard rate implies, when computable. */
  implied_tce: Flagged<number> | null;
  unit: string;
  engine_version: string;
  graph_version: string | null;
}

/** The market cell's read, or an explicit refusal to give one. */
export interface MarketAnchor {
  level: number | null;
  spread: number | null;
  unit: string;
  n_observations: number;
  n_contributors: number;
  as_of: string | null;
  basis_key: string | null;
  /** Null when usable; otherwise why no market verdict is available. */
  unavailable: string | null;
}

export interface QuoteToVerify {
  value: number | null;
  unit: string | null;
  basis: RateBasis;
  basis_known: boolean;
  firmness: "firm" | "indication";
}

export type Verdict = "below_breakeven" | "thin" | "workable" | "strong" | "unverifiable";

export interface Verification {
  verdict: Verdict;
  /** Signed distance from the engine breakeven, in the quote's unit. */
  vs_breakeven: number | null;
  vs_breakeven_pct: number | null;
  /** Signed distance from the market level, when a market verdict exists. */
  vs_market: number | null;
  vs_market_pct: number | null;
  /** How far outside the cell's spread, in spreads. Null when no market read. */
  market_z: number | null;
  basis_note: string;
  /** Everything that could not be established, stated rather than defaulted. */
  gaps: string[];
  engine: EngineAnchor;
  market: MarketAnchor;
}

/** Freshness horizon for a cell read. Past this the level is history, not market. */
export const MARKET_STALE_HOURS = 96;
/**
 * CORROBORATION floor — below this a cell is not a market read.
 *
 * This was a k-anonymity floor, and under the Market-Execution-SOW pivot that
 * reading is wrong: the shared plane now carries vessel and cargo identity
 * intact, and the only retained secrecy is CONTRIBUTOR anonymity, enforced
 * structurally at write time (X1.2) rather than by suppressing thin cells. X1
 * says it outright — the k-machinery is "reused for counting, not gating".
 *
 * The floor stays, because the evidence argument was always the stronger half:
 * three observations is the difference between a market level and a rumour, and
 * §2.6a's basis rule now applies to the shared plane too. What changes is what
 * the desk is TOLD when it fires — telling them a privacy rule blocked it would
 * send them looking for a permission that no longer exists.
 */
export const MARKET_MIN_CONTRIBUTORS = 3;
/** Margin under this share of breakeven is "thin", not "workable". */
export const THIN_MARGIN_PCT = 0.01;

const pct = (a: number, b: number): number | null =>
  b === 0 ? null : Math.round((a / b) * 1000) / 10;

/**
 * Judge a heard rate.
 *
 * `acting_for` decides what "good" means and nothing else does: the same number
 * that is strong for an owner is weak for a charterer, so the verdict is
 * computed from the seat rather than from the number's sign.
 */
export function verifyQuote(
  quote: QuoteToVerify,
  engine: EngineAnchor,
  market: MarketAnchor,
  actingFor: "charterer" | "owner" | "operator" | string | null,
): Verification {
  const gaps: string[] = [];
  const basis_note = describeBasis(quote.basis);

  if (!quote.basis_known) {
    gaps.push(
      "rate basis not established — not compared to the market cell, because a rate " +
      "on an unknown basis may belong to a different market entirely",
    );
  }
  if (quote.firmness === "indication") {
    gaps.push("quoted as an indication, not a firm offer — do not treat as committed");
  }
  if (quote.value === null) {
    gaps.push("no rate could be read from the message");
  }
  if (quote.unit && quote.unit !== engine.unit) {
    gaps.push(
      `quote is ${quote.unit} but the engine anchor is ${engine.unit} — cross-unit ` +
      `comparison must go through the engine, not a ratio here`,
    );
  }

  const comparable = quote.value !== null && (!quote.unit || quote.unit === engine.unit);

  const vs_breakeven = comparable ? round2(quote.value! - engine.breakeven.value) : null;
  const vs_breakeven_pct = comparable ? pct(vs_breakeven!, engine.breakeven.value) : null;

  // The market half is only computed when the quote's basis matches the cell's.
  const marketUsable =
    comparable &&
    quote.basis_known &&
    market.unavailable === null &&
    // A level of 0 is not a market — it is an empty aggregate that would make
    // any quote look infinitely strong.
    market.level !== null && market.level !== 0 &&
    market.basis_key !== null &&
    market.basis_key === basisKey(quote.basis);

  if (comparable && quote.basis_known && market.unavailable) gaps.push(market.unavailable);
  if (comparable && quote.basis_known && !market.unavailable) {
    if (market.basis_key === null) {
      // A cell whose OWN basis is unknown was previously treated as a wildcard
      // and compared against rv, trip-out, backhaul and period quotes alike.
      // That is the same "unknown basis is poison" rule, pointed the other way:
      // an unlabelled cell cannot certify anything.
      gaps.push(
        "market cell carries no rate basis, so it cannot be compared to a " +
        "basis-specific rate — the cell aggregation needs basis dimensioning " +
        "(Estimator-Spec §2.6a rule 2) before this comparison means anything",
      );
    } else if (market.basis_key !== basisKey(quote.basis)) {
      gaps.push(
        `cell is quoted on ${market.basis_key} and this rate is ${basisKey(quote.basis)} — ` +
        `converting between bases is an engine operation, not a comparison`,
      );
    } else if (market.level === null || market.level === 0) {
      // THE MISSING BRANCH. `marketUsable` drops a null-or-zero level with a
      // comment explaining why — an empty aggregate would make any quote look
      // infinitely strong — but pushed no gap, so the market half simply
      // vanished with nothing said. `options.ts` then printed
      // "cell:not used (basis not comparable to this rate)", which is a stated
      // reason that is FALSE: the basis matched exactly. A wrong explanation is
      // worse than a missing one, because the desk acts on it.
      gaps.push(
        market.level === null
          ? "market cell has no level yet — nothing has aggregated into it, so there is " +
            "no market read to compare this rate against"
          : "market cell aggregates to a level of 0, which is an empty cell rather than a " +
            "free market — comparing against it would make any quote look infinitely strong",
      );
    }
  }

  const vs_market = marketUsable ? round2(quote.value! - market.level!) : null;
  const vs_market_pct = marketUsable ? pct(vs_market!, market.level!) : null;
  const market_z =
    marketUsable && market.spread && market.spread > 0
      ? Math.round((vs_market! / market.spread) * 100) / 100
      : null;

  return {
    verdict: judge(vs_breakeven, market_z, actingFor, comparable, engine.breakeven.value),
    vs_breakeven, vs_breakeven_pct, vs_market, vs_market_pct, market_z,
    basis_note, gaps, engine, market,
  };
}

/**
 * Seat-relative verdict.
 *
 * For an OWNER a rate above breakeven is good. For a CHARTERER the identical
 * number read from the other chair is bad. The seat is resolved through
 * `resolveSide` rather than by string comparison here — testing
 * `actingFor === "charterer"` silently gave broker-covering-charterers the
 * owner's verdict while options.ts gave them the charterer's counter.
 *
 * An OPERATOR has no single direction (they trade the spread), so no
 * directional verdict is produced for them rather than quietly borrowing the
 * owner's.
 */
function judge(
  vsBreakeven: number | null,
  z: number | null,
  actingFor: string | null,
  comparable: boolean,
  engineBreakeven: number,
): Verdict {
  if (!comparable || vsBreakeven === null) return "unverifiable";

  const sign = favourableSign(resolveSide(actingFor));
  if (sign === 0) return "unverifiable";

  const favourable = sign * vsBreakeven;
  if (favourable < 0) return "below_breakeven";
  // "thin" was `favourable === 0` — a verdict of measure zero, so a rate one
  // cent over breakeven was reported as "workable". A margin under 1% of the
  // breakeven is thin in any real sense.
  if (favourable <= Math.abs(engineBreakeven) * THIN_MARGIN_PCT) return "thin";

  // Beyond a full spread in OUR favour is a genuinely strong number. z is
  // signed against the market level, so it needs the same seat inversion the
  // breakeven comparison got.
  if (z !== null && sign * z >= 1) return "strong";

  return "workable";
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** A cell read that refuses to answer, with the reason. */
export function unavailableMarket(unit: string, reason: string): MarketAnchor {
  return {
    level: null, spread: null, unit,
    n_observations: 0, n_contributors: 0, as_of: null, basis_key: null,
    unavailable: reason,
  };
}

/**
 * Build a market anchor from a cell snapshot, refusing when it is too thin or
 * too old. The refusal is the product here, not a failure of it.
 */
export function marketAnchorFrom(
  snapshot: {
    level: number | null; spread: number | null; n_observations: number;
    n_contributors: number; computed_at: string; basis_key?: string | null;
  } | null,
  unit: string,
  now: number = Date.now(),
): MarketAnchor {
  if (!snapshot) return unavailableMarket(unit, "no market cell snapshot for this class and lane");

  const ageH = (now - new Date(snapshot.computed_at).getTime()) / 3_600_000;
  if (snapshot.n_contributors < MARKET_MIN_CONTRIBUTORS) {
    return unavailableMarket(
      unit,
      `market cell not quotable: ${snapshot.n_contributors} corroborating source(s), ` +
      `floor is ${MARKET_MIN_CONTRIBUTORS} — a handful of observations is a rumour, ` +
      `not a market level`,
    );
  }
  if (ageH > MARKET_STALE_HOURS) {
    return unavailableMarket(
      unit,
      `market cell is ${Math.round(ageH)}h old (horizon ${MARKET_STALE_HOURS}h) — that is ` +
      `history, not the market`,
    );
  }
  return {
    level: snapshot.level,
    spread: snapshot.spread,
    unit,
    n_observations: snapshot.n_observations,
    n_contributors: snapshot.n_contributors,
    as_of: snapshot.computed_at,
    basis_key: snapshot.basis_key ?? null,
    unavailable: null,
  };
}
