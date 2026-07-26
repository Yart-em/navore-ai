/**
 * Relationship notes — behavioural leverage, accumulated from our own threads.
 *
 * This is the one dataset in the product that cannot be bought: how a specific
 * counterparty actually negotiates. Opening premium, concession per round, who
 * moves last, how fast they reply, whether their fixtures stick. A Baltic index
 * tells you the market; this tells you that THIS owner opens 8% high and always
 * concedes twice.
 *
 * Because it is uniquely valuable it is also uniquely dangerous to get wrong. A
 * desk will quote "they always concede 4%" in a live negotiation, so:
 *
 *  - Every statistic carries its `n`, and rows below the floor are marked
 *    `thin`. Consumers must degrade to qualitative language rather than quoting
 *    a fitted number — leverage.ts refuses a behavioural read on a thin row.
 *  - Only fixtures ABOVE the audited detection-precision threshold count, and
 *    disputed ones are excluded immediately (SOW F5 ground-truth guardrails).
 *    Otherwise the loop poisons itself: a bad auto-detection becomes a
 *    behavioural "fact" that shapes the next negotiation.
 *  - No LLM. Every number here is arithmetic over typed rows, so the same
 *    inputs always give the same notes and a surprising figure can be traced
 *    to the deals behind it.
 */

import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { favourableSign, resolveSide } from "./seat";

export const RELATIONSHIP_VERSION = "relationship-v1.0";

/** Below this many completed negotiations, statistics are `thin`. */
export const MIN_NEGOTIATIONS = 3;

/** Only detections at or above this confidence are ground truth (F5 guardrail). */
export const MIN_DETECTION_CONFIDENCE = 0.8;

/** Ceiling on ladder rows read per run. Hitting it is reported, never silent. */
const MAX_ROUNDS = 50_000;

export interface RoundRow {
  /** Present on rows read from the DB; absent in hand-built test ladders. */
  tenant_id?: string;
  negotiation_id: string;
  counterparty_id: string | null;
  round_no: number;
  moved_by: "us" | "counterparty";
  value: number | null;
  occurred_at: string;
}

export interface RelationshipStats {
  counterparties: number;
  written: number;
  thin: number;
  skipped_no_rounds: number;
  warnings: string[];
  errors: string[];
}

export interface CounterpartyNotes {
  counterparty_id: string;
  /** Their opening vs where it settled, as a fraction. Null when unmeasurable. */
  opening_premium: number | null;
  /**
   * Median fractional move per round, SIGNED: positive means they move toward
   * us, negative means they escalate. One value per negotiation, then the
   * median across negotiations.
   */
  concession_rate: number | null;
  settle_pattern: {
    median_rounds: number | null;
    /** Who put the last number on the table, most often. */
    last_mover: "us" | "counterparty" | null;
    n_settled: number;
  };
  reply_median_hours: number | null;
  /**
   * Of the negotiations that reached a fixture, the share whose fixture stuck
   * (undisputed and above the detection-precision threshold). Null when none
   * reached one — an unmeasured denominator, not a zero.
   */
  reliability: number | null;
  n_negotiations: number;
  n_fixtures: number;
  thin: boolean;
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * The stored key for the chair a note was read from.
 *
 * NOT the raw `negotiations.acting_for`. That is free-ish text — `owner`,
 * `Owners`, `broker_for_head_owners` all mean the tonnage chair — and keying a
 * row on the spelling makes each variant its own note, which is the same
 * fragmentation the seat key exists to prevent, one level down. Worse, the
 * READER matches this value exactly: a miss returns no row, which `copilot.ts`
 * reports as `thin: true`, silently losing a counterparty's entire history.
 *
 * `resolveSide` is where this vertical decides what a seat means; resolving here
 * rather than storing the string keeps that one decision in one place. A seat it
 * cannot classify is `seat_unknown` — which is also what the deriver withholds
 * the signed statistics for, so the two agree by construction.
 */
export function seatKey(actingFor: string | null | undefined): string {
  return resolveSide(actingFor ?? null) ?? "seat_unknown";
}

/**
 * Compute one counterparty's notes from their negotiation ladders.
 *
 * Exported and pure so the statistics can be tested against known ladders —
 * these numbers reach a live negotiation, and "looks about right" is not a
 * standard they can be held to.
 */
export function computeNotes(
  counterpartyId: string,
  rounds: RoundRow[],
  fixtures: { negotiation_id: string | null; disputed: boolean; detection_confidence: number | null }[],
  /**
   * The seat WE were in on these deals.
   *
   * Required for any signed statistic, and there is no honest default. "They
   * conceded" means their number moved in the direction that costs them, and
   * which direction that is depends entirely on which chair we were in — a
   * charterer counterparty concedes by paying MORE, an owner by asking LESS.
   * Without it, opening_premium and concession_rate are reported as null rather
   * than a coin-flip sign.
   */
  actingFor?: string | null,
): CounterpartyNotes {
  // +1 when a HIGHER number from them is a concession to us (we are tonnage
  // side, they pay), −1 when a lower one is (we are cargo side, they supply).
  const sign = favourableSign(resolveSide(actingFor ?? null));
  const byNegotiation = new Map<string, RoundRow[]>();
  for (const r of rounds) {
    const list = byNegotiation.get(r.negotiation_id) ?? [];
    list.push(r);
    byNegotiation.set(r.negotiation_id, list);
  }

  const openingPremiums: number[] = [];
  const concessions: number[] = [];
  const roundCounts: number[] = [];
  const lastMovers: ("us" | "counterparty")[] = [];
  const replyGapsH: number[] = [];

  for (const [, all] of byNegotiation) {
    const ordered = [...all].sort((a, b) => a.round_no - b.round_no ||
      (a.occurred_at < b.occurred_at ? -1 : 1));
    const theirs = ordered.filter((r) => r.moved_by === "counterparty" && r.value !== null);

    if (theirs.length >= 2) {
      const first = theirs[0].value!;
      const last = theirs[theirs.length - 1].value!;
      // Positive = they moved TOWARD us across the negotiation. Unsigned, an
      // owner who opens low and climbs looks identical to one who opens high
      // and concedes — opposite counterparties, same number.
      if (first !== 0 && sign !== 0) {
        openingPremiums.push(round3((sign * (last - first)) / Math.abs(first)));
      }
      // SIGNED against the seat, like opening_premium. Math.abs() reported a
      // counterparty who only ever moved AGAINST us (15000 → 16000 → 17000) as
      // "concedes ~6.7% per round", which leverage.ts then scored as leverage
      // FOR us — while opening_premium on the same ladder said they climbed.
      // Two statistics from one ladder must not contradict each other.
      const perRound: number[] = [];
      for (let i = 1; i < theirs.length && sign !== 0; i++) {
        const prev = theirs[i - 1].value!;
        const cur = theirs[i].value!;
        if (prev !== 0) perRound.push(round3((sign * (cur - prev)) / Math.abs(prev)));
      }
      // One number per NEGOTIATION, not per round. Pooling every round-move let
      // a single 12-round grind at 1% outvote two clean negotiations at 10%.
      const perNegotiation = median(perRound);
      if (perNegotiation !== null) concessions.push(perNegotiation);
    }

    if (ordered.length > 0) {
      roundCounts.push(Math.max(...ordered.map((r) => r.round_no)));
      lastMovers.push(ordered[ordered.length - 1].moved_by);
    }

    // Reply latency: our move → their next move.
    for (let i = 1; i < ordered.length; i++) {
      if (ordered[i - 1].moved_by === "us" && ordered[i].moved_by === "counterparty") {
        const gap =
          (new Date(ordered[i].occurred_at).getTime() -
            new Date(ordered[i - 1].occurred_at).getTime()) / 3_600_000;
        if (gap >= 0 && gap < 24 * 30) replyGapsH.push(round3(gap));
      }
    }
  }

  // Ground truth only: undisputed detections at or above the audited threshold.
  const trusted = fixtures.filter(
    (f) => !f.disputed && (f.detection_confidence ?? 1) >= MIN_DETECTION_CONFIDENCE,
  );
  const negotiationsWithFixture = new Set(
    trusted.map((f) => f.negotiation_id).filter((x): x is string => x !== null),
  );

  const nNegotiations = byNegotiation.size;
  // Reliability = of the negotiations that REACHED a fixture, how many stuck.
  //
  // Two wrong denominators were considered and rejected. Dividing by every
  // ladder counts still-live negotiations as failures (2 fixed of 2 concluded,
  // 4 open → 0.333 published as "unreliable"). Dividing by the TRUSTED fixtures
  // is degenerate — it is always 1.0 by construction. The honest denominator is
  // every negotiation that produced a fixture at all, disputed or not.
  const fixtureBearing = new Set(
    fixtures.map((f) => f.negotiation_id).filter((x): x is string => x !== null),
  );
  const counterMoves = lastMovers.filter((m) => m === "counterparty").length;

  return {
    counterparty_id: counterpartyId,
    opening_premium: median(openingPremiums),
    concession_rate: median(concessions),
    settle_pattern: {
      median_rounds: median(roundCounts),
      last_mover: lastMovers.length === 0
        ? null
        : counterMoves * 2 === lastMovers.length
          // A dead heat is not a pattern; saying so beats picking a side.
          ? null
          : counterMoves > lastMovers.length / 2 ? "counterparty" : "us",
      n_settled: negotiationsWithFixture.size,
    },
    reply_median_hours: median(replyGapsH),
    // Denominator is negotiations that actually CONCLUDED (reached a trusted
    // fixture or are otherwise done). Dividing by every ladder in the table
    // counted live negotiations as failures: two fixed out of two concluded,
    // with four still open, published as 0.333 reliability.
    reliability: fixtureBearing.size === 0
      ? null
      : round3(negotiationsWithFixture.size / fixtureBearing.size),
    n_negotiations: nNegotiations,
    n_fixtures: trusted.length,
    thin: nNegotiations < MIN_NEGOTIATIONS,
  };
}

/**
 * Recompute notes for every counterparty with negotiation history.
 *
 * Errors go to stats rather than aborting the run: one malformed ladder must
 * not cost every other counterparty its notes.
 */
export async function runRelationshipNotes(): Promise<RelationshipStats> {
  const db = supabaseAdmin();
  const stats: RelationshipStats = {
    counterparties: 0, written: 0, thin: 0, skipped_no_rounds: 0, warnings: [], errors: [],
  };

  // Page the whole table. A single `.limit(10_000).order(occurred_at asc)` was
  // worse than truncation: because it read OLDEST-first, once the table passed
  // 10k rows every tenant's notes froze at that watermark forever, and any
  // tenant onboarded afterwards got zero rows — no error, no warning, just
  // permanently absent notes.
  const rounds: RoundRow[] = [];
  const PAGE = 1_000;
  for (let from = 0; from < MAX_ROUNDS; from += PAGE) {
    const { data: page, error: roundsErr } = await db
      .from("negotiation_rounds")
      .select("tenant_id, negotiation_id, counterparty_id, round_no, moved_by, value, occurred_at")
      .not("counterparty_id", "is", null)
      .order("occurred_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (roundsErr) throw new Error(`negotiation_rounds fetch failed: ${roundsErr.message}`);
    rounds.push(...((page ?? []) as RoundRow[]));
    if ((page ?? []).length < PAGE) break;
    if (from + PAGE >= MAX_ROUNDS) {
      // Say so rather than silently deriving from a slice.
      stats.warnings.push(
        `negotiation_rounds exceeded the ${MAX_ROUNDS}-row ceiling — notes derived from a ` +
        `partial ladder set; raise MAX_ROUNDS or shard the worker by tenant`,
      );
    }
  }

  if (rounds.length === 0) {
    stats.warnings.push(
      "no negotiation rounds recorded — relationship notes cannot be derived until " +
      "ladders are being written (see /api/negotiation/round)",
    );
    return stats;
  }

  // Only the fixtures belonging to the ladders we actually read.
  const negotiationIds = [...new Set(rounds.map((r) => r.negotiation_id))];
  const fixtures: { tenant_id: string; negotiation_id: string | null; disputed: boolean; detection_confidence: number | null }[] = [];
  for (let i = 0; i < negotiationIds.length; i += 200) {
    const { data: page, error: fixErr } = await db
      .from("fixtures")
      .select("tenant_id, negotiation_id, disputed, detection_confidence")
      .in("negotiation_id", negotiationIds.slice(i, i + 200));
    if (fixErr) {
      // A failed fixtures read must NOT be absorbed into a warning and then
      // divided by: that published reliability = 0 for every counterparty,
      // "has never fixed with us" as measured fact. Refuse the run instead.
      throw new Error(
        `fixtures fetch failed (${fixErr.message}) — refusing to publish relationship ` +
        `notes, because reliability computed without fixtures reads as zero rather ` +
        `than unknown`,
      );
    }
    fixtures.push(...((page ?? []) as typeof fixtures));
  }

  // Group by (tenant, counterparty): notes are private-plane data and must
  // never pool two tenants' behavioural history for the same company.
  // The seat we were in, per negotiation — needed to sign the statistics.
  const seatByNegotiation = new Map<string, string | null>();
  {
    const negIds = [...new Set(rounds.map((r) => r.negotiation_id))];
    for (let i = 0; i < negIds.length; i += 200) {
      // THE ERROR IS CHECKED, and it is fatal, because this read is the
      // mechanism the grouping key is derived from. Dropping it left
      // `seatByNegotiation` empty, so every group keyed to `seat_unknown`, both
      // chairs' ladders merged back into one row — the exact thing 0041 and the
      // three-column key exist to prevent — and `opening_premium`/
      // `concession_rate` came out null because "conceded" has no direction
      // without a seat. `stats.written` still incremented and `stats.errors`
      // stayed empty, so the audit log recorded a clean run over notes that had
      // silently lost the distinction they are keyed on.
      //
      // Every other query in this file checks and throws; this was the one that
      // did not, and it is the one whose failure is invisible in the output.
      const { data: negs, error: negErr } = await db
        .from("negotiations")
        .select("id, acting_for")
        .in("id", negIds.slice(i, i + 200));
      if (negErr) {
        throw new Error(
          `seat lookup failed (${negErr.message}) — refusing to derive relationship notes ` +
          `without it: every counterparty would collapse to one seat-less row and quietly ` +
          `overwrite the per-seat history`,
        );
      }
      for (const n of negs ?? []) seatByNegotiation.set(n.id as string, (n.acting_for as string | null) ?? null);
    }
  }

  const groups = new Map<string, {
    tenant_id: string; counterparty_id: string; rounds: RoundRow[]; acting_for: string | null;
  }>();
  for (const r of rounds) {
    // The SEAT is part of the key. Grouping on (tenant, counterparty) alone
    // captured acting_for from whichever ladder arrived first and signed every
    // other ladder with it — so a counterparty we have faced from both chairs,
    // who conceded in both, published as "escalates ~0.6% per round", and the
    // result depended on row arrival order.
    const seat = seatByNegotiation.get(r.negotiation_id) ?? null;
    const key = `${r.tenant_id ?? ""}|${r.counterparty_id}|${seatKey(seat)}`;
    const g = groups.get(key) ?? {
      tenant_id: (r.tenant_id ?? "") as string,
      counterparty_id: r.counterparty_id as string,
      rounds: [],
      acting_for: seat,
    };
    g.rounds.push(r as RoundRow);
    groups.set(key, g);
  }
  stats.counterparties = groups.size;

  for (const [, g] of groups) {
    if (g.rounds.length === 0) { stats.skipped_no_rounds++; continue; }

    const negIds = new Set(g.rounds.map((r) => r.negotiation_id));
    const theirFixtures = fixtures
      .filter((f) => f.tenant_id === g.tenant_id && f.negotiation_id && negIds.has(f.negotiation_id))
      .map((f) => ({
        negotiation_id: f.negotiation_id as string | null,
        disputed: Boolean(f.disputed),
        detection_confidence: (f.detection_confidence as number | null) ?? null,
      }));

    const notes = computeNotes(g.counterparty_id, g.rounds, theirFixtures, g.acting_for);
    if (!g.acting_for) {
      stats.warnings.push(
        `${g.counterparty_id}: no acting_for on these negotiations — opening_premium and ` +
        `concession_rate withheld, because "conceded" has no direction without the seat`,
      );
    }

    const { error: upErr } = await db.from("relationship_notes").upsert(
      {
        tenant_id: g.tenant_id,
        counterparty_id: g.counterparty_id,
        // PART OF THE KEY, not an attribute. The grouping above already keys on
        // the seat and explains why; the upsert then conflicted on
        // (tenant_id, counterparty_id) alone, so the two seat groups overwrote
        // each other and the last iteration won — reinstating the arrival-order
        // dependence the comment twenty lines up says it fixed. 0041 adds the
        // column and the three-column unique index.
        //
        // The RESOLVED SIDE, not the raw string. `negotiations.acting_for` is
        // free-ish text — `owner`, `Owners`, `broker_for_head_owners` — and a
        // raw key makes each spelling its own row, which is the same
        // fragmentation the seat key exists to prevent, one level down. It is
        // also what the READER has to match on, and a reader that misses gets
        // `thin: true` and silently loses the counterparty's whole history.
        // `resolveSide` is the one place this vertical decides what a seat
        // means; using anything else here would be a second opinion.
        acting_for: seatKey(g.acting_for),
        opening_premium: notes.opening_premium,
        settle_pattern: notes.settle_pattern,
        reliability: notes.reliability,
        n_negotiations: notes.n_negotiations,
        n_fixtures: notes.n_fixtures,
        thin: notes.thin,
        derivation: {
          deriver_version: RELATIONSHIP_VERSION,
          concession_rate: notes.concession_rate,
          reply_median_hours: notes.reply_median_hours,
          min_detection_confidence: MIN_DETECTION_CONFIDENCE,
          thin_floor: MIN_NEGOTIATIONS,
          basis:
            "our own ladders only; fixtures counted as ground truth only when undisputed " +
            "and at or above the audited detection-precision threshold",
        },
        recomputed_at: new Date().toISOString(),
      },
      { onConflict: "tenant_id,counterparty_id,acting_for" },
    );
    if (upErr) { stats.errors.push(`${g.counterparty_id}: ${upErr.message}`); continue; }

    stats.written++;
    if (notes.thin) stats.thin++;
  }

  if (stats.thin > 0) {
    stats.warnings.push(
      `${stats.thin} of ${stats.written} counterparties are below the ${MIN_NEGOTIATIONS}-negotiation ` +
      `floor and are marked thin — consumers must not quote their fitted numbers`,
    );
  }

  await appendAuditLog(db, "worker:relationship-notes", { stats });
  return stats;
}
