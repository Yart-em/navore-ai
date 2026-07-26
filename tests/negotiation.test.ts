import { test } from "node:test";
import assert from "node:assert/strict";

import { loadAnchors } from "../lib/negotiation/anchors";
import { basisKey, describeBasis, parseRateBasis, sameBasis } from "../lib/negotiation/basis";
import { readLeverage } from "../lib/negotiation/leverage";
import { resolveSide } from "../lib/negotiation/seat";
import { priceOptions } from "../lib/negotiation/options";
import { computeNotes, MIN_DETECTION_CONFIDENCE } from "../lib/negotiation/relationship";
import {
  MARKET_MIN_CONTRIBUTORS, MARKET_STALE_HOURS, marketAnchorFrom,
  unavailableMarket, verifyQuote, type EngineAnchor, type MarketAnchor,
} from "../lib/negotiation/verify";
import { fakeSupabase } from "./fake-supabase";

// ---------------------------------------------------------------------------
// Rate basis — §2.6a. An unknown-basis rate in the index is poison.
// ---------------------------------------------------------------------------

test("market shorthand resolves to a trip type", () => {
  assert.equal(parseRateBasis("14.5k rv ecsa").basis.trip_type, "round_voyage");
  assert.equal(parseRateBasis("15k t/o med/f east").basis.trip_type, "trip_out");
  assert.equal(parseRateBasis("11k bhaul").basis.trip_type, "backhaul");
  assert.equal(parseRateBasis("12k fhaul").basis.trip_type, "fronthaul");
  assert.equal(parseRateBasis("13k for 3-5 months").basis.trip_type, "period");
});

test("delivery terms and redelivery range are parsed", () => {
  const p = parseRateBasis("15k t/o dop dely Gibraltar redel Spore-Japan");
  assert.equal(p.basis.delivery, "dop");
  assert.equal(p.basis.redelivery_range, "Spore-Japan");
  assert.equal(p.basis.delivery_position, "Gibraltar");
});

test("the term the message states first wins, not the one listed first", () => {
  // "not aps, dop" must read as DOP. Matching by pattern-list order would
  // return APS — a term the message explicitly rejected.
  assert.equal(parseRateBasis("15k t/o not aps, dop basis").basis.delivery, "dop");
  assert.equal(parseRateBasis("15k trip out, not rv").basis.trip_type, "trip_out");
});

test("'rv' does not match inside an unrelated word", () => {
  // A substring match here would silently reclassify a fronthaul as a round.
  assert.equal(parseRateBasis("vessel on arrival at load port").basis.trip_type, null);
});

test("a rate with no stated basis is basis-UNKNOWN and cannot aggregate", () => {
  const p = parseRateBasis("owners are asking 14.5");
  assert.equal(p.known, false);
  assert.ok(p.gap && p.gap.includes("trip type"));
  assert.equal(basisKey(p.basis), null, "an unaggregatable rate must have no cell key");
});

test("trip type alone is enough to aggregate; missing delivery is a stated gap", () => {
  const p = parseRateBasis("14.5k rv");
  assert.equal(p.known, true, "trip type is the aggregation key");
  assert.ok(p.gap && p.gap.includes("delivery"), "the remaining gap must still be declared");
  assert.equal(basisKey(p.basis), "round_voyage|delivery_unknown");
});

test("explicit text beats a caller hint — a hint never overwrites what was written", () => {
  const p = parseRateBasis("15k trip out med/feast", { trip_type: "round_voyage" });
  assert.equal(p.basis.trip_type, "trip_out", "the message said trip out");
});

test("a fronthaul does not pool with a directionless trip out", () => {
  // regression: both mapped to "trip_out", so a 19k fronthaul and a 14k
  // undirected trip shared a basisKey and aggregated together.
  const fh = parseRateBasis("19k fhaul aps").basis;
  const to = parseRateBasis("14k t/o aps").basis;
  assert.equal(fh.trip_type, "fronthaul");
  assert.equal(to.trip_type, "trip_out");
  assert.equal(sameBasis(fh, to), false);
  assert.notEqual(basisKey(fh), basisKey(to));
});

test("'vc' alone does not make a gas-carrier enquiry a voyage charter", () => {
  assert.equal(parseRateBasis("vc gas carrier enquiry").basis.trip_type, null);
  assert.equal(parseRateBasis("24 usd/mt v/c").basis.trip_type, "single_voyage");
});

test("a thin margin over breakeven is 'thin', not 'workable'", () => {
  // regression: `thin` required EXACT equality with breakeven, so a rate one
  // cent over it was reported as workable.
  assert.equal(verifyQuote(quoted(14001), engine(14000), cell(14500), "owner").verdict, "thin");
  assert.equal(verifyQuote(quoted(14000), engine(14000), cell(14500), "owner").verdict, "thin");
  assert.equal(verifyQuote(quoted(13999), engine(14000), cell(14500), "owner").verdict, "below_breakeven");
});

test("walk_away carries whether it is a floor or a ceiling", () => {
  const ow = strategyFor("owner", 12000, 13000).options.find((o) => o.kind === "walk_away")!;
  const ch = strategyFor("charterer", 16000, 15000).options.find((o) => o.kind === "walk_away")!;
  assert.equal(ow.bound, "floor", "the tonnage side goes no lower");
  assert.equal(ch.bound, "ceiling", "the cargo side pays no more");
});

test("the counter never crosses its own walk-away", () => {
  for (const [seat, be, heard, mkt] of [
    ["owner", 14000, 13000, 13500], ["charterer", 14000, 15000, 14800],
    ["owner", 14000, 12000, 12500], ["charterer", 14000, 16000, 15500],
  ] as const) {
    const s = priceOptions({
      verification: verifyQuote(quoted(heard), engine(be), cell(mkt), seat),
      leverage: readLeverage({ ...noLeverage, acting_for: seat, alternatives_count: 3 }),
      acting_for: seat, counterparty_opening: null, counterparty_concession_rate: 0.04,
    });
    const rec = s.options.find((o) => o.kind === "recommend")!.value!;
    const settle = s.options.find((o) => o.kind === "expected_settle")!.value!;
    const walk = s.options.find((o) => o.kind === "walk_away")!.value!;
    const sign = seat === "owner" ? 1 : -1;
    assert.ok(sign * (rec - walk) >= -0.01, `${seat}: counter ${rec} is past walk-away ${walk}`);
    assert.ok(sign * (settle - walk) >= -0.01, `${seat}: settle ${settle} is past walk-away ${walk}`);
  }
});

test("a below-breakeven offer is never described as 'take it'", () => {
  // regression: the same answer said "take it" at 13000 and "walk below 14000".
  const s = strategyFor("owner", 14000, 13000);
  const rec = s.options.find((o) => o.kind === "recommend")!;
  assert.ok(!/Take it/i.test(rec.rationale), `still says take it: ${rec.rationale}`);
  assert.ok(rec.value! >= 14000, "the counter must be at least breakeven");
  assert.match(rec.rationale, /no version of this fixture that works/);
});

test("the concession rate actually moves the forecast", () => {
  // regression: it appeared only in the rationale string while the arithmetic
  // ignored it, so "they concede at their usual 400%" described a number that
  // would have been identical at 0.5%.
  const rigid = strategyFor("owner", 12000, 13000, 0.005);
  const generous = strategyFor("owner", 12000, 13000, 0.20);
  const a = rigid.options.find((o) => o.kind === "expected_settle")!.value!;
  const b = generous.options.find((o) => o.kind === "expected_settle")!.value!;
  assert.notEqual(a, b, "a freely-conceding counterparty must land nearer our number");
  assert.ok(b > a, `generous ${b} should land above rigid ${a} for an owner`);
});

test("risk is priced on the right basis for each side", () => {
  const ow = strategyFor("owner", 12000, 13000).options.find((o) => o.kind === "risk")!;
  assert.match(ow.rationale, /idle day/, "the tonnage side idles a ship it owns");

  const ch = strategyFor("charterer", 16000, 15000).options.find((o) => o.kind === "risk")!;
  assert.ok(!/idle day/.test(ch.rationale), "a charterer has no ship to idle");
  assert.match(ch.rationale, /re-fix/);
});

test("a broker's leverage matches the side they cover", () => {
  // regression: leverage.ts compared acting_for by string, so broker seats
  // scored 0.00 "balanced" on facts that scored +1.00 for their principal.
  const ch = readLeverage({ ...noLeverage, acting_for: "charterer", alternatives_count: 6 });
  const br = readLeverage({ ...noLeverage, acting_for: "broker_for_charterer", alternatives_count: 6 });
  assert.equal(br.score, ch.score, "a broker covering charterers reads as a charterer");
  assert.equal(br.factors.find((f) => f.id === "alternatives")!.direction, "us");
});

test("a directionless seat gets no directional drift claim", () => {
  for (const move of [0.08, -0.08]) {
    const r = readLeverage({ ...noLeverage, acting_for: "operator", cell_move_1w: move });
    assert.equal(r.factors.find((f) => f.id === "cell_move")!.direction, "neutral",
      `operator claimed a direction on a ${move} move`);
  }
});

test("signed statistics are withheld when the seat is unknown", () => {
  const n = computeNotes("cp1", [
    round("n1", 1, "counterparty", 16000), round("n1", 2, "counterparty", 15000),
  ], [], null);
  assert.equal(n.concession_rate, null, "'conceded' has no direction without the seat");
  assert.equal(n.opening_premium, null);
});

test("an escalating counterparty is not reported as conceding", () => {
  // regression: Math.abs() made 15000 -> 16000 -> 17000 read as "concedes 6.7%
  // per round", which leverage.ts then scored as leverage FOR us.
  const n = computeNotes("cp1", [
    round("n1", 1, "counterparty", 15000),
    round("n1", 2, "counterparty", 16000),
    round("n1", 3, "counterparty", 17000),
  ], [], "charterer");
  assert.ok(n.concession_rate! < 0, `escalation must be negative, got ${n.concession_rate}`);
  assert.ok(n.opening_premium! < 0, "and must agree in sign with opening_premium");
});

test("one long grind does not outvote several clean negotiations", () => {
  const grind = Array.from({ length: 12 }, (_, i) =>
    round("grind", i + 1, "counterparty", 15000 * Math.pow(0.99, i)));
  const clean = [
    round("a", 1, "counterparty", 15000), round("a", 2, "counterparty", 13500),
    round("b", 1, "counterparty", 15000), round("b", 2, "counterparty", 13500),
  ];
  const n = computeNotes("cp1", [...grind, ...clean], [], "charterer");
  assert.ok(n.concession_rate! > 0.05,
    `pooled rounds let the 1%/round grind dominate: ${n.concession_rate}`);
});

test("different bases are never the same basis", () => {
  const rv = parseRateBasis("14.5k rv aps").basis;
  const to = parseRateBasis("14.5k t/o aps").basis;
  assert.equal(sameBasis(rv, to), false);
  assert.notEqual(basisKey(rv), basisKey(to));
});

test("describeBasis says 'basis unstated' rather than implying one", () => {
  assert.match(describeBasis(parseRateBasis("14.5").basis), /unstated/);
});

test("period ranges parse in every form a desk writes them", () => {
  // regression: requiring a hyphen missed the SLASH form, which is the standard
  // dry-cargo period shorthand — every one of these fell to basis-unknown.
  for (const t of [
    "abt 4/6 months", "11/13 mos", "abt 4 to 6 months", "min 11 max 13 months",
    "12 months timecharter", "one year tc", "period 3-5 mos", "13k for 3-5 months",
  ]) {
    assert.equal(parseRateBasis(t).basis.trip_type, "period", `missed: ${t}`);
  }
});

test("a duration describing the SHIP is still not a period charter", () => {
  assert.equal(
    parseRateBasis("handy 28k dwt, 3 months since drydock, backhaul cont/med 9k").basis.trip_type,
    "backhaul",
  );
  assert.equal(parseRateBasis("12 yrs old, trip out at 15k").basis.trip_type, "trip_out");
});

test("ambiguity means two PRICED bases, not two mentions", () => {
  // A quote sheet writes the rate immediately before its basis; refuse those.
  for (const t of ["14.5 rv / 16 t/o", "quoting 14k bhaul and 19k fhaul same ship"]) {
    assert.equal(parseRateBasis(t).known, false, `should refuse: ${t}`);
  }
  // A passing reference reads as obvious to a human and must not be refused.
  for (const [t, want] of [
    ["last fronthaul we did was 19k; this is a rv", "round_voyage"],
    ["unlike the fronthaul, this trip out is short", "trip_out"],
  ] as const) {
    const p = parseRateBasis(t);
    assert.equal(p.known, true, `wrongly refused: ${t} (${p.gap})`);
    assert.equal(p.basis.trip_type, want, "and must report the basis it actually means");
  }
});

test("a hinted DELIVERY cannot establish the cell key either", () => {
  // regression: trip_type was guarded against hint-only establishment and
  // delivery was not — but basisKey is trip|delivery, so a model coin-flip
  // between APS and DOP moved the rate into a different cell, flagged clean.
  const p = parseRateBasis("rv far east", { delivery: "aps" });
  assert.equal(p.known, false);
  assert.ok(p.gap && /delivery terms supplied as a hint/.test(p.gap));
});

test("broker seats resolve from what the inferrer actually emits", () => {
  // lib/chat/seat.ts slugifies the model's free text, so this sees "the owners",
  // "head owners", "chrtrs" — prefix matching blocked every one of them.
  for (const [seat, want] of [
    ["broker_for_the_charterers", "cargo"], ["broker_for_head_owners", "tonnage"],
    ["broker_for_chrtrs", "cargo"], ["broker_for_receivers", "cargo"],
    ["owners", "tonnage"], ["charterers", "cargo"],
  ] as const) {
    assert.equal(resolveSide(seat), want, `${seat} did not resolve`);
  }
});

// ---------------------------------------------------------------------------
// Verification — seat-relative, and refuses rather than guesses
// ---------------------------------------------------------------------------

const engine = (breakeven: number, source: "sourced" | "assumed" = "sourced"): EngineAnchor => ({
  breakeven: { value: breakeven, source },
  implied_tce: null,
  unit: "usd_per_day",
  engine_version: "voyage-v2",
  graph_version: "1.0.0",
});

// basis_key matches what `quoted()` parses ("14.5k rv aps"), because a cell
// with no basis is now refused rather than treated as a wildcard.
const cell = (level: number, spread = 500, basis_key = "round_voyage|aps"): MarketAnchor => ({
  level, spread, unit: "usd_per_day",
  n_observations: 12, n_contributors: 5,
  as_of: "2026-07-26T00:00:00.000Z", basis_key, unavailable: null,
});

const quoted = (value: number, text = "14.5k rv aps") => {
  const b = parseRateBasis(text);
  return { value, unit: "usd_per_day", basis: b.basis, basis_known: b.known, firmness: "firm" as const };
};

test("the same number is good for an owner and bad for a charterer", () => {
  const owner = verifyQuote(quoted(15000), engine(14000), cell(14500), "owner");
  const charterer = verifyQuote(quoted(15000), engine(14000), cell(14500), "charterer");
  assert.equal(owner.vs_breakeven, 1000);
  assert.equal(charterer.vs_breakeven, 1000, "the arithmetic is identical");
  assert.notEqual(owner.verdict, charterer.verdict, "but the verdict must invert with the seat");
  assert.equal(charterer.verdict, "below_breakeven", "a charterer paying over breakeven is losing");
});

test("no seat means no directional verdict", () => {
  const v = verifyQuote(quoted(15000), engine(14000), cell(14500), null);
  assert.equal(v.verdict, "unverifiable");
});

test("a basis-unknown quote is never compared to a cell", () => {
  const v = verifyQuote(quoted(15000, "owners want 15k"), engine(14000), cell(14500), "owner");
  assert.equal(v.vs_market, null, "no market comparison without a basis");
  assert.ok(v.gaps.some((g) => /basis not established/.test(g)));
  assert.equal(v.vs_breakeven, 1000, "the engine comparison is still valid");
});

test("a cell level of zero is not a market", () => {
  const empty: MarketAnchor = { ...cell(0) };
  const v = verifyQuote(quoted(13200), engine(13000), empty, "owner");
  assert.equal(v.vs_market, null, "an empty aggregate would make any quote look infinitely strong");
});

test("without a market read, clearing breakeven is NOT advice to accept", () => {
  // regression: with no comparable cell the anchor falls back to breakeven, so
  // `remaining` is 0 and the headline read "Take it, or hold at their number" —
  // presented as a recommendation on the strength of our own costs alone.
  const noCell: MarketAnchor = { ...cell(14500), basis_key: null };
  const s2 = priceOptions({
    verification: verifyQuote(quoted(15000), engine(14000), noCell, "owner"),
    leverage: readLeverage({ ...noLeverage, alternatives_count: 3 }),
    acting_for: "owner", counterparty_opening: null, counterparty_concession_rate: 0.04,
  });
  const rec = s2.options.find((o) => o.kind === "recommend")!;
  assert.ok(!/Take it/i.test(rec.rationale), `still reads as advice to accept: ${rec.rationale}`);
  assert.match(rec.rationale, /do not read this as advice to accept/);
});

test("an unused cell is never cited as provenance", () => {
  // regression: the audit line printed "cell:0 as of …" — a traceability chip
  // asserting the market read zero, which no cell produced.
  const noCell: MarketAnchor = { ...cell(14500), basis_key: null };
  const s2 = priceOptions({
    verification: verifyQuote(quoted(15000), engine(14000), noCell, "owner"),
    leverage: readLeverage({ ...noLeverage, alternatives_count: 3 }),
    acting_for: "owner", counterparty_opening: null, counterparty_concession_rate: 0.04,
  });
  for (const o of s2.options) {
    assert.ok(!o.derived_from.some((d) => /^cell:0/.test(d)), `fabricated cell citation: ${o.kind}`);
    assert.ok(o.derived_from.some((d) => /^cell:not used/.test(d)), `${o.kind} must say the cell was unused`);
  }
});

test("a sourced breakeven yields a sourced counter even with no market", () => {
  // regression: `sourced` required a market level, so it was unreachable
  // wherever the cell was not comparable — i.e. almost always.
  const noCell: MarketAnchor = { ...cell(14500), basis_key: null };
  const s2 = priceOptions({
    verification: verifyQuote(quoted(15000), engine(14000), noCell, "owner"),
    leverage: readLeverage({ ...noLeverage, alternatives_count: 3 }),
    acting_for: "owner", counterparty_opening: null, counterparty_concession_rate: 0.04,
  });
  assert.equal(s2.options.find((o) => o.kind === "recommend")!.source, "sourced");
});

test("the cargo side still gets a priced risk without a market read", () => {
  // regression: the charterer branch keyed solely on the cell, so risk was
  // permanently null for one of the two seats.
  const noCell: MarketAnchor = { ...cell(14500), basis_key: null };
  const s2 = priceOptions({
    verification: verifyQuote(quoted(15000), engine(16000), noCell, "charterer"),
    leverage: readLeverage({ ...noLeverage, acting_for: "charterer", alternatives_count: 3 }),
    acting_for: "charterer", counterparty_opening: null, counterparty_concession_rate: 0.04,
  });
  const risk = s2.options.find((o) => o.kind === "risk")!;
  assert.notEqual(risk.value, null, "the cargo side must still get a number");
  assert.match(risk.rationale, /No market read/);
});

test("a cell with NO basis of its own is refused, not treated as a wildcard", () => {
  // regression: `basis_key === null` was a wildcard, so one unlabelled cell
  // certified rv, trip-out, backhaul and period quotes alike.
  const unlabelled: MarketAnchor = { ...cell(14500), basis_key: null };
  const v = verifyQuote(quoted(15000), engine(14000), unlabelled, "owner");
  assert.equal(v.vs_market, null);
  assert.ok(v.gaps.some((g) => /carries no rate basis/.test(g)));
});

test("a cell on a different basis is refused, not converted in place", () => {
  const onTripOut: MarketAnchor = { ...cell(14500), basis_key: "trip_out|aps" };
  const v = verifyQuote(quoted(15000, "14.5k rv aps"), engine(14000), onTripOut, "owner");
  assert.equal(v.vs_market, null);
  assert.ok(v.gaps.some((g) => /engine operation, not a comparison/.test(g)));
});

test("a thinly-corroborated cell is not quotable, and says why", () => {
  const m = marketAnchorFrom(
    { level: 14500, spread: 400, n_observations: 4, n_contributors: MARKET_MIN_CONTRIBUTORS - 1,
      computed_at: new Date().toISOString() },
    "usd_per_day",
  );
  // The floor is an EVIDENCE floor, not a privacy one. Under the market-plane
  // pivot the shared plane carries identity intact and only CONTRIBUTOR
  // anonymity is retained — enforced at write time, not by suppressing thin
  // cells. Telling the desk a privacy rule blocked the quote would send them
  // looking for a permission that no longer exists.
  assert.ok(m.unavailable && /corroborating source/.test(m.unavailable), m.unavailable ?? "");
  assert.ok(!/k-anonym/.test(m.unavailable ?? ""), "the privacy framing is retired");
  assert.equal(m.level, null, "a cell below the floor must not carry a level");
});

test("a stale cell is history, not market", () => {
  const old = new Date(Date.now() - (MARKET_STALE_HOURS + 10) * 3_600_000).toISOString();
  const m = marketAnchorFrom(
    { level: 14500, spread: 400, n_observations: 40, n_contributors: 9, computed_at: old },
    "usd_per_day",
  );
  assert.ok(m.unavailable && /history, not the market/.test(m.unavailable));
});

test("a cross-unit quote is not divided into a ratio", () => {
  const q = { ...quoted(24), unit: "usd_per_mt" };
  const v = verifyQuote(q, engine(14000), cell(14500), "owner");
  assert.equal(v.verdict, "unverifiable");
  assert.ok(v.gaps.some((g) => /must go through the engine/.test(g)));
});

test("an indication is flagged as not committed", () => {
  const v = verifyQuote({ ...quoted(15000), firmness: "indication" }, engine(14000), cell(14500), "owner");
  assert.ok(v.gaps.some((g) => /indication, not a firm offer/.test(g)));
});

// ---------------------------------------------------------------------------
// Leverage — unknowns must not masquerade as measured neutrals
// ---------------------------------------------------------------------------

const noLeverage = {
  alternatives_count: null, days_to_laycan: null, competing_cargoes: null,
  cell_move_1w: null, counterparty_concession_rate: null,
  counterparty_reply_median_hours: null, acting_for: "owner" as const,
};

test("with nothing measurable the leverage score is null, not zero", () => {
  const r = readLeverage(noLeverage);
  assert.equal(r.score, null, "zero would read as 'balanced', which is a claim we cannot make");
  assert.equal(r.unknown.length, 5);
});

test("unknown factors are excluded from the mean, not counted as neutral", () => {
  const onlyOne = readLeverage({ ...noLeverage, alternatives_count: 6 });
  // One strongly-directional known factor should dominate; averaging in four
  // unmeasured zeroes would dilute it to 0.2 and look considered.
  assert.ok(Math.abs(onlyOne.score!) > 0.5, `diluted by unknowns: ${onlyOne.score}`);
});

test("alternatives help the charterer; competing cargoes help the owner", () => {
  const ch = readLeverage({ ...noLeverage, acting_for: "charterer", alternatives_count: 6 });
  assert.equal(ch.factors.find((f) => f.id === "alternatives")!.direction, "us");

  const ow = readLeverage({ ...noLeverage, acting_for: "owner", alternatives_count: 6 });
  assert.equal(ow.factors.find((f) => f.id === "alternatives")!.direction, "counterparty");

  const ow2 = readLeverage({ ...noLeverage, acting_for: "owner", competing_cargoes: 6 });
  assert.equal(ow2.factors.find((f) => f.id === "competing_cargoes")!.direction, "us");
});

test("a tightening laycan pressures us, never them", () => {
  const r = readLeverage({ ...noLeverage, days_to_laycan: 2 });
  const f = r.factors.find((x) => x.id === "laycan")!;
  assert.equal(f.direction, "counterparty");
  assert.ok(f.magnitude > 0.5);
});

test("a rising market favours the owner and hurts the charterer", () => {
  const ow = readLeverage({ ...noLeverage, acting_for: "owner", cell_move_1w: 0.05 });
  assert.equal(ow.factors.find((f) => f.id === "cell_move")!.direction, "us");
  const ch = readLeverage({ ...noLeverage, acting_for: "charterer", cell_move_1w: 0.05 });
  assert.equal(ch.factors.find((f) => f.id === "cell_move")!.direction, "counterparty");
});

// ---------------------------------------------------------------------------
// Priced options — the LLM never computes these
// ---------------------------------------------------------------------------

const strategyFor = (seat: string | null, breakeven = 14000, heard = 15000, concession: number | null = 0.04) =>
  priceOptions({
    verification: verifyQuote(quoted(heard), engine(breakeven), cell(14500), seat),
    leverage: readLeverage({ ...noLeverage, acting_for: seat ?? "owner", alternatives_count: 3 }),
    acting_for: seat,
    counterparty_opening: null,
    counterparty_concession_rate: concession,
  });

test("no seat blocks the whole strategy rather than picking a direction", () => {
  const s = strategyFor(null);
  assert.equal(s.options.length, 0);
  assert.ok(s.blocked && /no seat established/.test(s.blocked));
});

test("an unverifiable quote blocks pricing rather than anchoring on a guess", () => {
  // Genuinely uncomparable: a $/mt quote against a $/day engine anchor, so
  // there is no vs_breakeven to price from.
  const crossUnit = { ...quoted(24), unit: "usd_per_mt" };
  const s = priceOptions({
    verification: verifyQuote(crossUnit, engine(14000), cell(14500), "owner"),
    leverage: readLeverage(noLeverage),
    acting_for: "owner",
    counterparty_opening: null,
    counterparty_concession_rate: null,
  });
  assert.equal(s.options.length, 0);
  assert.ok(s.blocked && /could not be verified/.test(s.blocked));
});

test("all four options are priced, and walk-away is the engine breakeven", () => {
  const s = strategyFor("owner");
  assert.deepEqual(
    s.options.map((o) => o.kind),
    ["recommend", "expected_settle", "walk_away", "risk"],
  );
  assert.equal(s.options.find((o) => o.kind === "walk_away")!.value, 14000);
});

test("direction follows the seat", () => {
  assert.equal(strategyFor("owner").direction, "hold_up");
  assert.equal(strategyFor("charterer").direction, "push_down");
  assert.equal(strategyFor("operator").direction, "both_ways");
  assert.equal(strategyFor("broker_for_owner").direction, "hold_up");
  assert.equal(strategyFor("broker_for_charterer").direction, "push_down");
});

test("an owner counters up toward the market; a charterer counters down", () => {
  // Owner: heard 13000, market 14500 — there is 1500 of ground to argue for.
  const ow = strategyFor("owner", 12000, 13000);
  assert.ok(
    ow.options.find((o) => o.kind === "recommend")!.value! > 13000,
    "an owner short of the market must counter upward",
  );

  // Charterer: heard 15000, market 14500 — they are paying over, so push down.
  const ch = strategyFor("charterer", 16000, 15000);
  assert.ok(
    ch.options.find((o) => o.kind === "recommend")!.value! < 15000,
    "a charterer over the market must counter downward",
  );
});

test("when their number already beats our target we do not counter for more", () => {
  // regression: the reserve was a fraction of |anchor − heard|, so the counter
  // grew the FURTHER AHEAD we already were — an owner hearing 15000 against a
  // 14500 market countered 15700, risking the deal for ground already won.
  const ow = strategyFor("owner", 14000, 15000); // market 14500 < heard
  const rec = ow.options.find((o) => o.kind === "recommend")!;
  assert.equal(rec.value, 15000, "counter should hold at their number, not exceed it");
  assert.match(rec.rationale, /already past your target/);
});

test("expected settle always lies between the counter and their number", () => {
  for (const [seat, be, heard] of [
    ["owner", 12000, 13000], ["charterer", 16000, 15000], ["owner", 14000, 15000],
  ] as const) {
    const s = strategyFor(seat, be, heard);
    const rec = s.options.find((o) => o.kind === "recommend")!.value!;
    const settle = s.options.find((o) => o.kind === "expected_settle")!.value!;
    const lo = Math.min(rec, heard);
    const hi = Math.max(rec, heard);
    assert.ok(
      settle >= lo - 0.01 && settle <= hi + 0.01,
      `${seat}: settle ${settle} outside [${lo}, ${hi}] is not a forecast`,
    );
  }
});

test("a broker covering charterers gets the charterer's verdict AND direction", () => {
  // regression: verify.ts tested `actingFor === "charterer"` so a broker
  // covering charterers fell through to OWNER logic, while options.ts resolved
  // it correctly — verdict and counter pointed opposite ways in one answer.
  const v = verifyQuote(quoted(15000), engine(14000), cell(14500), "broker_for_charterer");
  assert.equal(v.verdict, "below_breakeven", "paying over breakeven is bad for the cargo side");

  const s = strategyFor("broker_for_charterer", 16000, 15000);
  assert.equal(s.direction, "push_down");
  assert.ok(s.options.find((o) => o.kind === "recommend")!.value! < 15000);
});

test("an operator is not silently given the owner's direction", () => {
  const s = strategyFor("operator", 14000, 15000);
  assert.equal(s.options.length, 0, "the spread has no single counter");
  assert.ok(s.blocked && /spread/.test(s.blocked));
  assert.equal(verifyQuote(quoted(15000), engine(14000), cell(14500), "operator").verdict, "unverifiable");
});

test("an unrecognised seat blocks rather than defaulting to a side", () => {
  const s = strategyFor("broker_for_martians", 14000, 15000);
  assert.equal(s.options.length, 0);
  assert.ok(s.blocked && /could not be resolved/.test(s.blocked));
});

test("a defaulted concession rate is never reported as sourced", () => {
  const withMeasured = strategyFor("owner", 12000, 13000, 0.04);
  const withDefault = strategyFor("owner", 12000, 13000, null);
  assert.equal(withMeasured.options.find((o) => o.kind === "expected_settle")!.source, "sourced");
  assert.equal(withDefault.options.find((o) => o.kind === "expected_settle")!.source, "assumed");
  assert.ok(
    withDefault.options.find((o) => o.kind === "expected_settle")!
      .derived_from.some((d) => /ASSUMED/.test(d)),
    "the assumption must be visible in the derivation, not just the flag",
  );
});

test("every option names the engine and cell it came from", () => {
  for (const o of strategyFor("owner").options) {
    assert.ok(o.derived_from.some((d) => d.startsWith("engine:")), `${o.kind} lacks engine provenance`);
    assert.ok(o.derived_from.some((d) => d.startsWith("breakeven:")), `${o.kind} lacks the breakeven`);
  }
});

test("an assumed breakeven propagates to the walk-away flag", () => {
  const s = priceOptions({
    verification: verifyQuote(quoted(15000), engine(14000, "assumed"), cell(14500), "owner"),
    leverage: readLeverage({ ...noLeverage, alternatives_count: 3 }),
    acting_for: "owner",
    counterparty_opening: null,
    counterparty_concession_rate: 0.04,
  });
  assert.equal(s.options.find((o) => o.kind === "walk_away")!.source, "assumed");
});

test("risk is unpriced, and says so, when there is no market to re-fix against", () => {
  const s = priceOptions({
    verification: verifyQuote(
      quoted(15000), engine(14000), unavailableMarket("usd_per_day", "no snapshot"), "owner",
    ),
    leverage: readLeverage({ ...noLeverage, alternatives_count: 3 }),
    acting_for: "owner",
    counterparty_opening: null,
    counterparty_concession_rate: 0.04,
  });
  const risk = s.options.find((o) => o.kind === "risk")!;
  // usd_per_day still prices idle days, so this one IS priced — assert the
  // rationale is honest about where it came from.
  assert.ok(risk.value !== null);
  assert.ok(risk.derived_from.some((d) => /remarket_days/.test(d) && /ASSUMED/.test(d)));
});

// ---------------------------------------------------------------------------
// Relationship notes — the numbers a desk will quote out loud
// ---------------------------------------------------------------------------

const round = (
  neg: string, no: number, by: "us" | "counterparty", value: number | null, hoursFromStart = 0,
) => ({
  negotiation_id: neg, counterparty_id: "cp1", round_no: no, moved_by: by, value,
  occurred_at: new Date(Date.UTC(2026, 6, 1, hoursFromStart)).toISOString(),
});

test("opening premium is signed — coming down is not the same as climbing", () => {
  const camedown = computeNotes("cp1", [
    round("n1", 1, "counterparty", 16000), round("n1", 2, "counterparty", 15000),
  ], [], "charterer");
  assert.ok(camedown.opening_premium! > 0, "conceding from the opening is positive");

  const climbed = computeNotes("cp1", [
    round("n2", 1, "counterparty", 14000), round("n2", 2, "counterparty", 15000),
  ], [], "charterer");
  assert.ok(climbed.opening_premium! < 0, "climbing from the opening must not read the same");
});

test("concession rate is the median move per round", () => {
  const n = computeNotes("cp1", [
    round("n1", 1, "counterparty", 16000),
    round("n1", 2, "counterparty", 15200), // 5%
    round("n1", 3, "counterparty", 15200 * 0.95), // 5%
  ], [], "charterer");
  assert.ok(Math.abs(n.concession_rate! - 0.05) < 0.005, `got ${n.concession_rate}`);
});

test("reply latency measures our move to their answer, not every gap", () => {
  const n = computeNotes("cp1", [
    round("n1", 1, "us", 14000, 0),
    round("n1", 2, "counterparty", 15000, 6),
    round("n1", 3, "us", 14500, 30),
    round("n1", 4, "counterparty", 14800, 34),
  ], [], "charterer");
  assert.equal(n.reply_median_hours, 5, "median of 6h and 4h");
});

test("a dead heat on last-mover is reported as no pattern", () => {
  const n = computeNotes("cp1", [
    round("n1", 1, "us", 1), round("n2", 1, "counterparty", 1),
  ], [], "charterer");
  assert.equal(n.settle_pattern.last_mover, null, "1-1 is not a tendency");
});

test("disputed and low-confidence fixtures are excluded from ground truth", () => {
  const rounds = [
    round("n1", 1, "counterparty", 15000), round("n2", 1, "counterparty", 15000),
    round("n3", 1, "counterparty", 15000),
  ];
  const n = computeNotes("cp1", rounds, [
    { negotiation_id: "n1", disputed: false, detection_confidence: 0.95 },
    { negotiation_id: "n2", disputed: true, detection_confidence: 0.99 },
    { negotiation_id: "n3", disputed: false, detection_confidence: MIN_DETECTION_CONFIDENCE - 0.1 },
  ]);
  assert.equal(n.n_fixtures, 1, "only the undisputed, high-confidence detection counts");
  assert.ok(Math.abs(n.reliability! - 1 / 3) < 0.01);
});

test("a counterparty faced from both chairs is scored per chair", () => {
  // regression: grouping on (tenant, counterparty) captured acting_for from
  // whichever ladder arrived first, so a counterparty who conceded in BOTH
  // published as escalating — and the result depended on row arrival order.
  const asCharterer = computeNotes("cp1", [
    round("nA", 1, "counterparty", 16000), round("nA", 2, "counterparty", 15000),
  ], [], "charterer");
  const asOwner = computeNotes("cp1", [
    round("nB", 1, "counterparty", 12000), round("nB", 2, "counterparty", 13000),
  ], [], "owner");
  assert.ok(asCharterer.concession_rate! > 0, "conceding as charterer reads positive");
  assert.ok(asOwner.concession_rate! > 0, "conceding as owner reads positive too");
});

test("a thin sample is flagged so no one quotes its fitted numbers", () => {
  const thin = computeNotes("cp1", [round("n1", 1, "counterparty", 15000)], [], "charterer");
  assert.equal(thin.thin, true);
  assert.equal(thin.n_negotiations, 1);

  const solid = computeNotes("cp1", [
    round("n1", 1, "counterparty", 15000), round("n2", 1, "counterparty", 15000),
    round("n3", 1, "counterparty", 15000),
  ], [], "charterer");
  assert.equal(solid.thin, false);
});

test("a counterparty with no usable numbers yields nulls, not zeroes", () => {
  const n = computeNotes("cp1", [round("n1", 1, "counterparty", null)], [], "charterer");
  assert.equal(n.opening_premium, null);
  assert.equal(n.concession_rate, null);
});

test("scarcity is leverage for whoever benefits from it, in both chairs", () => {
  // Zero was hard-coded to "counterparty" for BOTH seats. That is right from
  // the charterer's chair — no ships to choose from — and exactly inverted from
  // the owner's, for whom no competing ship is the strongest possible hand. An
  // owner facing zero alternatives scored -0.80, WORSE than facing one, and the
  // biased read then set the counter and the settle in options.ts.
  const dir = (r: ReturnType<typeof readLeverage>, id: string) =>
    r.factors.find((f) => f.id === id)!.direction;
  const mag = (r: ReturnType<typeof readLeverage>, id: string) =>
    r.factors.find((f) => f.id === id)!.magnitude;

  const ownerNoShips = readLeverage({ ...noLeverage, acting_for: "owner", alternatives_count: 0 });
  const chNoShips = readLeverage({ ...noLeverage, acting_for: "charterer", alternatives_count: 0 });
  assert.equal(dir(ownerNoShips, "alternatives"), "us", "nobody else can lift this cargo");
  assert.equal(dir(chNoShips, "alternatives"), "counterparty", "and the charterer has no choice");

  // Facing one ship must not be BETTER for the owner than facing none.
  const ownerOneShip = readLeverage({ ...noLeverage, acting_for: "owner", alternatives_count: 1 });
  assert.ok(
    (ownerNoShips.score ?? 0) > (ownerOneShip.score ?? 0),
    `scarcity must help the owner: ${ownerNoShips.score} vs ${ownerOneShip.score}`,
  );

  // The mirror, which was inverted the same way — and scored 0.0 where its
  // twin scored 0.8, so the same market fact counted for one chair only.
  const chNoCargoes = readLeverage({ ...noLeverage, acting_for: "charterer", competing_cargoes: 0 });
  const ownNoCargoes = readLeverage({ ...noLeverage, acting_for: "owner", competing_cargoes: 0 });
  assert.equal(dir(chNoCargoes, "competing_cargoes"), "us", "nothing else wants this ship");
  assert.equal(dir(ownNoCargoes, "competing_cargoes"), "counterparty");
  assert.equal(
    mag(chNoCargoes, "competing_cargoes"), mag(ownerNoShips, "alternatives"),
    "a mirror is only a mirror if it is the same size",
  );

  // And a broker resolves to the side they cover, as everywhere else here.
  const brokerOwner = readLeverage({
    ...noLeverage, acting_for: "broker_for_owner", alternatives_count: 0,
  });
  assert.equal(dir(brokerOwner, "alternatives"), "us");
});

test("an empty market cell says so, instead of blaming the basis", () => {
  // `marketUsable` drops a null-or-zero level with a comment explaining why —
  // an empty aggregate would make any quote look infinitely strong — but pushed
  // no gap, so the market half vanished with nothing said. `options.ts` then
  // printed "cell:not used (basis not comparable to this rate)", a stated
  // reason that is FALSE when the basis matched exactly. A wrong explanation is
  // worse than a missing one, because the desk goes and fixes the wrong thing.
  const zero = verifyQuote(quoted(15000), engine(14000), cell(0), "owner");
  assert.equal(zero.vs_market, null, "an empty cell is still not a comparison");
  assert.ok(
    zero.gaps.some((g) => /aggregates to a level of 0/.test(g)),
    `the reason must be stated: ${JSON.stringify(zero.gaps)}`,
  );
  assert.equal(
    zero.gaps.some((g) => /basis/.test(g) && /not comparable|converting between bases/.test(g)),
    false,
    "and it must not blame the basis, which matched exactly",
  );

  const none = verifyQuote(
    quoted(15000), engine(14000), { ...cell(1), level: null }, "owner",
  );
  assert.ok(none.gaps.some((g) => /no level yet/.test(g)));

  // A usable cell still produces the comparison and no such gap.
  const ok = verifyQuote(quoted(15000), engine(14000), cell(14500), "owner");
  assert.equal(ok.vs_market, 500);
  assert.equal(ok.gaps.some((g) => /no level yet|aggregates to a level of 0/.test(g)), false);
});

test("an engine run with no recorded provenance is 'assumed', not 'sourced'", async () => {
  // `Object.values({}).some(...)` is false, so a run carrying no `input_flags`
  // at all — an older run, a route that never wrote them — was labelled
  // `sourced`: the strongest provenance claim this system makes, awarded for an
  // absence of evidence. The SOW rule is that every number is flagged
  // sourced|assumed, and "we did not record it" is assumed. The breakeven is
  // about to be quoted at a counterparty.
  const run = (outputs: Record<string, unknown>) => fakeSupabase({
    estimates: [{
      id: "e1", engine_version: "voyage-v2", inputs: {}, outputs,
      cargo_order_id: null, created_at: "2026-07-26T00:00:00.000Z",
    }],
  }).db;
  const lookup = {
    tenant_id: "11111111-1111-4111-8111-111111111111",
    negotiation_id: null, market_cell_id: null, estimate_id: "e1",
    unit: "usd_per_day" as const, basis_key: "round_voyage|aps",
  };

  const noFlags = await loadAnchors(run({ breakeven: 14_000, breakeven_unit: "usd_per_day" }), lookup);
  assert.equal(noFlags.engine?.breakeven.source, "assumed", "no flags is not clean flags");
  assert.match(noFlags.engine!.breakeven.note!, /recorded no input provenance/);

  const allSourced = await loadAnchors(
    run({ breakeven: 14_000, breakeven_unit: "usd_per_day", input_flags: { bunker_price: { source: "sourced" } } }),
    lookup,
  );
  assert.equal(allSourced.engine?.breakeven.source, "sourced");
  assert.equal(allSourced.engine?.breakeven.note, undefined);

  const oneAssumed = await loadAnchors(
    run({
      breakeven: 14_000, breakeven_unit: "usd_per_day",
      input_flags: { bunker_price: { source: "assumed" }, hire: { source: "sourced" } },
    }),
    lookup,
  );
  assert.equal(oneAssumed.engine?.breakeven.source, "assumed");
  assert.match(oneAssumed.engine!.breakeven.note!, /assumed, not sourced/);
});
