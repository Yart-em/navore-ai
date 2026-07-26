/**
 * Counter-strategy as PRICED OPTIONS (SOW F5).
 *
 * The deliverable of a negotiation turn is not "push back a bit" — it is four
 * numbers a desk can act on: what to counter, where this realistically settles,
 * where we walk, and what being wrong costs. Every one of them is computed
 * here, in code.
 *
 * THE LLM NEVER COMPUTES THESE. That is the SOW's second non-negotiable rule
 * and it is load-bearing in exactly this file: a model asked for a counter will
 * produce a plausible number, and a plausible number in a negotiation is
 * indistinguishable from a real one until the deal is lost. The model's job is
 * to write the message in the counterparty's register, citing these figures.
 *
 * Every option is anchored to a stage outcome id, so the chip in the answer
 * traces back to the engine run and cell snapshot that produced it — the
 * traceability chain of §3.2, mechanically rather than by convention.
 */

import type { LeverageRead } from "./leverage";
import type { Verification } from "./verify";
import { favourableSign, resolveSide, type Side } from "./seat";

export type OptionKind = "recommend" | "expected_settle" | "walk_away" | "risk";

export interface PricedOption {
  kind: OptionKind;
  /** The number, in the verification's unit. Null when it cannot be priced. */
  value: number | null;
  unit: string;
  /** One line a desk can read without unpacking the arithmetic. */
  rationale: string;
  /** Every input that produced it, so the chip can be clicked through. */
  derived_from: string[];
  /** `sourced` only when every input was itself sourced. */
  source: "sourced" | "assumed";
  /**
   * For walk_away: whether the number is a FLOOR (tonnage side — go no lower)
   * or a CEILING (cargo side — pay no more). Without it a caller comparing a
   * heard rate to walk_away has to re-derive the seat to know which way to
   * compare, and half of them will get it wrong.
   */
  bound?: "floor" | "ceiling";
  /** Null when priced; otherwise why this option has no number. */
  unavailable: string | null;
}

export interface StrategyOptions {
  options: PricedOption[];
  /** Direction of travel for the seat we are in. */
  direction: "push_down" | "hold_up" | "both_ways" | "undetermined";
  /** Populated when the whole strategy is unavailable, e.g. no seat. */
  blocked: string | null;
  engine_version: string;
  /** Set by the caller once the stage outcome row exists. */
  stage_outcome_id?: string | null;
}

/**
 * How far past our own breakeven to open, as a fraction of the gap to market.
 * Opening AT breakeven leaves nothing to concede, and a desk that cannot
 * concede reads as inflexible rather than firm.
 */
const OPENING_RESERVE = 0.35;

/** Default per-round concession when the counterparty has no measured pattern. */
const DEFAULT_CONCESSION = 0.03;

/** Days to re-market if this deal dies — the denominator of the risk number. */
const DEFAULT_REMARKET_DAYS = 7;

export interface StrategyInputs {
  verification: Verification;
  leverage: LeverageRead;
  acting_for: "charterer" | "owner" | "operator" | string | null;
  /**
   * Their opening number, when this is not the first round. Currently recorded
   * for the ladder rather than priced from — stated here so a caller does not
   * assume passing it changes the arithmetic.
   */
  counterparty_opening?: number | null;
  /** Measured concession per round; null when relationship notes are thin. */
  counterparty_concession_rate: number | null;
  /** Idle days if we walk — drives the risk figure. */
  remarket_days?: number | null;
}

/**
 * Price the four options.
 *
 * Returns `blocked` rather than guessing whenever the seat or the anchor is
 * missing. A counter-strategy without a seat is not a weaker answer, it is a
 * coin flip presented as advice — there is no neutral estimate.
 */
export function priceOptions(input: StrategyInputs): StrategyOptions {
  const { verification: v, leverage, acting_for } = input;
  const unit = v.engine.unit;
  const engine_version = v.engine.engine_version;

  if (!acting_for) {
    return {
      options: [], direction: "undetermined", engine_version,
      blocked:
        "no seat established for this thread — every option below would point the wrong " +
        "way half the time. Resolve acting_for first (F14 raises the question).",
    };
  }
  // Seat first, THEN the anchor. `verdict` is "unverifiable" both when the
  // quote could not be compared and when the seat has no direction, so testing
  // it first reported "could not be verified against the engine" for an
  // operator whose quote verified perfectly well — a misleading reason is worse
  // than a blunt one.
  const side: Side | null = resolveSide(acting_for);
  const sign = favourableSign(side);
  if (sign === 0) {
    return {
      options: [], direction: directionFor(acting_for), engine_version,
      blocked: side === "spread"
        ? "an operator trades the spread, so a single counter has no direction — price " +
          "the charter-in and the relet separately and compare the pair"
        : `seat "${acting_for}" could not be resolved to a side — no directional advice ` +
          `is possible without knowing which way "good" points`,
    };
  }

  if (v.vs_breakeven === null) {
    return {
      options: [], direction: directionFor(acting_for), engine_version,
      blocked:
        `quote could not be verified against the engine (${v.gaps.join("; ") || "no comparable rate"}) — ` +
        `pricing options off an unverified anchor would dress a guess as arithmetic`,
    };
  }

  const wantsHigher = sign === 1;
  const breakeven = v.engine.breakeven.value;
  const heard = breakeven + v.vs_breakeven;
  // The market may only anchor the counter if VERIFY actually used it. Gating
  // on `unavailable` alone re-performed the comparison verify had just refused:
  // a round-voyage quote was countered at a fronthaul cell's level, +6,750/day
  // above the number heard, and flagged `sourced`. `vs_market !== null` is the
  // single source of truth for "this cell is comparable to this rate".
  const marketLevel = v.vs_market !== null ? v.market.level : null;

  // The target we argue toward: the market when we have a usable read, else our
  // own breakeven. Both are stated, never blended silently.
  const anchor = marketLevel ?? breakeven;
  // `sourced` describes the ANCHOR the number was built from. Requiring a market
  // level made it unreachable whenever the cell was unusable, so a counter built
  // on a fully sourced breakeven was reported as assumed.
  const anchorSourced = v.engine.breakeven.source === "sourced";
  const haveMarket = marketLevel !== null;

  // --- recommend ------------------------------------------------------------
  // How much ground is left between their number and our target, IN OUR FAVOUR.
  //
  // Using |anchor − heard| made the counter more aggressive the BETTER their
  // offer was: an owner hearing 15,000 against a 13,000 market countered 15,700,
  // arguing for more the further ahead they already were. Only the shortfall
  // toward our target is negotiable ground; once their number is past the
  // target there is nothing left to argue for.
  const remaining = Math.max(0, sign * (anchor - heard));
  const leverageScale = leverage.score === null ? 1 : 1 + Math.max(-0.5, Math.min(0.5, leverage.score));
  const rawRecommend = remaining === 0
    ? heard
    : heard + sign * remaining * (1 + OPENING_RESERVE * leverageScale);

  // Never counter on the wrong side of our own walk-away. Without this the same
  // answer told the desk to "take it" at 13,000 and to "walk below 14,000" —
  // and 306 of 1,152 grid cases put the counter past the breakeven it was
  // simultaneously told to walk at. Breakeven is a floor for the tonnage side
  // and a ceiling for the cargo side; the counter must respect it.
  const belowWalkAway = sign * (rawRecommend - breakeven) < 0;
  const recommend = belowWalkAway ? breakeven : rawRecommend;
  const heardUnworkable = sign * (heard - breakeven) < 0;

  // --- expected settle ------------------------------------------------------
  // Where this lands if both sides concede. Midpoint of the two live numbers,
  // pulled toward whoever holds leverage — and CLAMPED between them, because a
  // settle outside the bargaining range is not a forecast, it is a bug.
  // The concession rate must actually MOVE the forecast. It previously appeared
  // only in the rationale string while the arithmetic ignored it, so the line
  // "expect to land near X if they concede at their usual 4%" was true of a
  // number that would have been identical at 0.5% or 400%.
  const concession = input.counterparty_concession_rate ?? DEFAULT_CONCESSION;
  // A counterparty who concedes freely lands nearer OUR number; a rigid one
  // lands nearer theirs. Normalised against the default so the midpoint is the
  // behaviour of an average counterparty.
  const concessionBias = Math.max(-0.35, Math.min(0.35,
    (concession - DEFAULT_CONCESSION) / (DEFAULT_CONCESSION * 4)));
  const mid = (recommend + heard) / 2 + (recommend - heard) * concessionBias;
  const pull = (leverage.score ?? 0) * Math.abs(recommend - heard) * 0.25;
  const lo = Math.min(recommend, heard);
  const hi = Math.max(recommend, heard);
  const clampedSettle = Math.max(lo, Math.min(hi, mid + sign * pull));
  // Same floor/ceiling rule: a settle forecast past breakeven forecasts a deal
  // we would not do.
  const expectedSettle = sign * (clampedSettle - breakeven) < 0 ? breakeven : clampedSettle;

  // --- walk away -----------------------------------------------------------
  // Breakeven itself: the MINIMUM acceptable on the tonnage side, the MAXIMUM
  // worth paying on the cargo side. Same number, opposite meaning.
  const walkAway = breakeven;

  // --- risk ----------------------------------------------------------------
  // What walking costs depends on WHICH SIDE walks. The tonnage side eats idle
  // days on a ship it still owns; the cargo side owns no ship to idle and eats
  // the re-fixing spread instead. Emitting "7 idle days at breakeven" to a
  // charterer was a number with no referent.
  const remarketDays = input.remarket_days ?? DEFAULT_REMARKET_DAYS;
  const riskValue = wantsHigher
    ? (unit === "usd_per_day" ? round2(breakeven * remarketDays) : null)
    // Cargo side: the exposure is what re-fixing costs. Against the market when
    // we have one; otherwise against our own breakeven, which is always known.
    // Keying it solely on the cell made this null whenever the cell was not
    // comparable — i.e. for one of the two seats, most of the time.
    : round2(Math.abs((marketLevel ?? breakeven) - heard));

  const derivedCommon = [
    `engine:${engine_version}`,
    `breakeven:${round2(breakeven)} (${v.engine.breakeven.source})`,
    // Cite the cell ONLY when it actually anchored the number. Guarding on
    // `unavailable` while `marketLevel` was null printed "cell:0 as of …" — a
    // traceability chip asserting the market read zero, which no cell produced.
    haveMarket && v.market.as_of
      ? `cell:${round2(marketLevel!)} as of ${v.market.as_of.slice(0, 10)} (n=${v.market.n_observations})`
      // NAME THE REASON THAT APPLIES, or say it is unknown. The fallback string
      // asserted "basis not comparable to this rate" for every case the cell was
      // not used — including a cell whose basis matched exactly and simply had
      // no level yet. A traceability chip that states a false cause is worse
      // than one that states none: the desk goes and fixes the wrong thing.
      : `cell:not used (${
          v.market.unavailable ??
          (v.market.level === null
            ? "cell has no level yet — nothing has aggregated into it"
            : v.market.level === 0
              ? "cell aggregates to 0, which is an empty cell rather than a free market"
              : "basis not comparable to this rate")
        })`,
    `leverage:${leverage.score === null ? "unmeasured" : leverage.score.toFixed(2)}`,
    `basis:${v.basis_note}`,
  ];

  const flag = (extraSourced: boolean): "sourced" | "assumed" =>
    anchorSourced && extraSourced ? "sourced" : "assumed";

  const options: PricedOption[] = [
    {
      kind: "recommend",
      value: round2(recommend),
      unit,
      rationale: heardUnworkable
        // Their number is the wrong side of breakeven: this is not a "take it".
        ? `Their ${round2(heard)} is ${wantsHigher ? "below" : "above"} your breakeven of ` +
          `${round2(breakeven)} — counter at ${round2(recommend)} (breakeven) at the very least. ` +
          `There is no version of this fixture that works at their number.`
        : remaining === 0
          ? haveMarket
            ? `Their ${round2(heard)} is already past your target of ${round2(anchor)} — ` +
              `counter-arguing risks the deal for ground you have already won. Take it, or ` +
              `hold at their number.`
            // WITHOUT a market read this is NOT "take it". Clearing our own
            // breakeven says the fixture is not loss-making; it says nothing
            // about whether the number is good, and presenting it as a
            // recommendation to accept was the single most misleading output
            // this module produced.
            : `Their ${round2(heard)} clears your breakeven of ${round2(breakeven)} by ` +
              `${round2(Math.abs(heard - breakeven))}, so the fixture is not loss-making. ` +
              `But there is no comparable market cell, so nothing here says whether it is a ` +
              `GOOD number — do not read this as advice to accept.`
          : `Counter at ${round2(recommend)} — ${wantsHigher ? "above" : "below"} their ` +
            `${round2(heard)}, leaving ${round2(Math.abs(recommend - expectedSettle))} of room to ` +
            `concede toward the expected settle.`,
      derived_from: [...derivedCommon, `reserve:${(OPENING_RESERVE * leverageScale).toFixed(2)} of the gap`],
      source: flag(true),
      unavailable: null,
    },
    {
      kind: "expected_settle",
      value: round2(expectedSettle),
      unit,
      rationale:
        `Expect to land near ${round2(expectedSettle)} if they concede at their usual ` +
        `${(concession * 100).toFixed(1)}% per round.`,
      derived_from: [
        ...derivedCommon,
        input.counterparty_concession_rate === null
          ? `concession:${(DEFAULT_CONCESSION * 100).toFixed(1)}% ASSUMED — no measured pattern for this counterparty`
          : `concession:${(concession * 100).toFixed(1)}% measured`,
      ],
      // Never "sourced" on a defaulted concession rate — that is the number most
      // likely to be quoted back as if we had measured it.
      source: flag(input.counterparty_concession_rate !== null),
      unavailable: null,
    },
    {
      kind: "walk_away",
      value: round2(walkAway),
      unit,
      rationale:
        `Walk ${wantsHigher ? "below" : "above"} ${round2(walkAway)} — that is the engine ` +
        `breakeven, and past it the fixture destroys value however the market moves.`,
      derived_from: derivedCommon,
      source: v.engine.breakeven.source,
      bound: wantsHigher ? "floor" : "ceiling",
      unavailable: null,
    },
    {
      kind: "risk",
      value: riskValue,
      unit: wantsHigher && unit === "usd_per_day" ? "usd" : unit,
      rationale: riskValue === null
        ? wantsHigher
          ? "Cost of walking cannot be priced in this unit — idle-day exposure needs a $/day anchor."
          : "Cost of walking cannot be priced without a market read to re-fix against."
        : wantsHigher
          ? `Walking costs about ${riskValue} — ${remarketDays} idle day(s) at breakeven ` +
            `before a replacement fixes.`
          : haveMarket
            ? `Walking costs about ${riskValue} — the gap between their number and the market ` +
              `you would have to re-fix at.`
            : `Walking exposes about ${riskValue} — the gap between their number and your ` +
              `breakeven. No market read, so this is your own economics, not a re-fix price.`,
      derived_from: [...derivedCommon, `remarket_days:${remarketDays} ASSUMED`],
      source: "assumed",
      unavailable: riskValue === null
        ? (wantsHigher ? "idle-day exposure needs a $/day anchor" : "no market read to re-fix against")
        : null,
    },
  ];

  return { options, direction: directionFor(acting_for), engine_version, blocked: null };
}

function directionFor(actingFor: string): StrategyOptions["direction"] {
  // Same resolver verify.ts uses, so the verdict and the counter can never
  // disagree about which way the desk is arguing.
  const side = resolveSide(actingFor);
  if (side === "cargo") return "push_down";
  if (side === "tonnage") return "hold_up";
  if (side === "spread") return "both_ways";
  return "undetermined";
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
