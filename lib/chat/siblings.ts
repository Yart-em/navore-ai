/**
 * Desk visibility, Layer 2 — the RETRIEVAL half.
 *
 * A firm's desks each keep their own book (Layer 1, verbatim, own-desk only).
 * This is the other lane: what the REST of the firm is seeing, coarsened into a
 * band and a row count, never a quotable fact. HANDOFF assigns this half to
 * `lib/chat/**` and calls it the load-bearing one. It is, for one reason:
 *
 *   COARSEN AT RETRIEVAL, NEVER AT RENDER.
 *
 * If sibling rows reach the context window raw and the model is merely
 * *instructed* to hint rather than quote, that is not a boundary, it is a
 * request — and models do not reliably keep in-context secrets. A broker who
 * asks the right way gets the number. So the raw rows never leave this file:
 * what goes onward is what `coarsenSiblingRows` returns, and nothing else.
 *
 * FOUR THINGS THIS DELIBERATELY DOES NOT DO:
 *
 *  1. It does not accept sibling data from the CALLER. `runTurn`'s `retrieved`
 *     is request-supplied and always has been, which is fine for a desk's own
 *     documents — but a caller who could hand in a "sibling signal" could hand
 *     in a raw one, or claim sibling provenance for anything at all. This layer
 *     is fetched server-side or it does not exist.
 *  2. It does not read a row whose `desk_id` is NULL. Unattributed rows are
 *     firm-shared Layer-1 material (0032 stamps new writes; older rows and
 *     every ingest-derived row are null). Treating "we do not know whose this
 *     is" as "somebody else's" would quietly widen the lane every time
 *     attribution failed.
 *  3. It does not re-implement the gate or the coarsening. `desk_sees_siblings`
 *     (0027) and `coarsenSiblingRows` (`lib/desk/coarsen.ts`) are each the ONE
 *     definition of their rule. Two copies of a confidentiality rule drift, and
 *     the copy that drifts is the one that leaks.
 *  4. It does not claim anonymity. Within a 2–5 desk firm nothing is anonymous;
 *     the cross-tenant k>=3 rule does not transfer. The label says
 *     "de-identified, not quotable", which is what is true.
 *
 * DEFAULT OFF, and the default lives in the database. `desk_sees_siblings`
 * returns false for a desk with no row, so a firm that has never heard of this
 * feature gets today's behaviour exactly.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  assertNoIdentityFields, coarsenSiblingRows, HARD_MIN_ROWS,
  type CoarsenedSignal, type SiblingRow,
} from "@/lib/desk/coarsen";

export const SIBLINGS_VERSION = "chat-siblings-v1.0";

/**
 * Ceiling on rows read per turn. The read is bounded because it is on the hot
 * path of every chat turn for an opted-in desk; hitting the cap is reported
 * rather than silently narrowing the picture.
 */
export const MAX_SIBLING_ROWS = 500;

/** Ceiling on signals rendered, newest-first. A window is not a report. */
export const MAX_SIBLING_SIGNALS = 6;

export interface SiblingRead {
  signals: CoarsenedSignal[];
  /** Why there are no signals, when there are none. Never silent. */
  reason: string | null;
  warnings: string[];
}

const NONE = (reason: string): SiblingRead => ({ signals: [], reason, warnings: [] });

/**
 * The sibling-desk signals this reader may see, already coarsened.
 *
 * NEVER THROWS into the turn: a hint that cannot be built is a hint the desk
 * does not get, not a conversation that fails. The one exception is deliberate
 * and is not an exception at all — if `assertNoIdentityFields` fires, the whole
 * batch is dropped rather than repaired, because a boundary violation means the
 * shape of the data is not what this code believes and repairing it would be
 * guessing about a leak.
 */
export async function loadSiblingSignals(
  db: SupabaseClient,
  input: {
    tenantId: string;
    /** The READER's desk. Null means unattributed — no Layer 2, by rule (2). */
    deskId: string | null;
    /** Cells this desk actually trades, from its client profile. */
    cellIds: number[];
    now: Date;
  },
): Promise<SiblingRead> {
  if (!input.deskId) {
    return NONE("this thread has no desk, so there is no reader to grant the sibling layer to");
  }
  if (input.cellIds.length === 0) {
    return NONE("this desk has no watched cells, so there is nothing to compare against");
  }

  try {
    // THE GATE FIRST, AND BEFORE ANY SIBLING ROW IS FETCHED. Not for speed —
    // so that a bug downstream cannot leak rows that were never permitted to be
    // read. `desk_sees_siblings` is the single definition; an absent row is
    // false, so this is off unless a human turned it on.
    const { data: allowed, error: gateErr } = await db
      .rpc("desk_sees_siblings", { p_desk_id: input.deskId });
    if (gateErr) {
      // Fail CLOSED. An unreadable gate is not an open gate.
      return NONE(`sibling layer gate could not be read (${gateErr.message}) — treated as off`);
    }
    if (allowed !== true) {
      return NONE("sibling layer is off for this desk (desk_visibility.sibling_layer)");
    }

    // The floor is the firm's, and its only default lives in 0027's column
    // default — read it, never hard-code a second one.
    //
    // THE ERROR IS DESTRUCTURED, and the fallback is the coarsener's hard clamp
    // BY NAME. This read dropped its error and fell back to `NaN`, and NaN did
    // not degrade to the clamp — it REMOVED the floor, because
    // `Math.max(2, NaN)` is NaN and `1 < NaN` is false. A transient failure to
    // read `desk_visibility` therefore published a SINGLE sibling row as a ±3%
    // band around its exact value. The gate one call above fails closed; this
    // failed open, and that asymmetry is the defect regardless of how often the
    // read fails.
    const { data: vis, error: visErr } = await db
      .from("desk_visibility").select("min_rows")
      .eq("desk_id", input.deskId).maybeSingle();
    if (visErr) {
      return NONE(
        `the row floor could not be read (${visErr.message}) — withholding rather than ` +
        `guessing at a confidentiality parameter`,
      );
    }
    const minRows = typeof vis?.min_rows === "number" && Number.isFinite(vis.min_rows)
      ? vis.min_rows
      : HARD_MIN_ROWS;

    // SIBLING ROWS ONLY: this tenant, these cells, not quarantined, and a desk
    // that is NOT the reader's and NOT NULL.
    //
    // `.neq()` alone would in fact drop the nulls — `desk_id <> $1` is UNKNOWN
    // for a NULL desk and UNKNOWN rows are filtered — so `.not(is null)` is
    // redundant in SQL and kept deliberately: the rule "unattributed rows are
    // never siblings" is load-bearing, and it should be visible in the query
    // rather than inferred from three-valued logic by whoever reads it next.
    // (An earlier version of this comment claimed `.neq` would KEEP the nulls,
    // then refuted itself in the same sentence.)
    const { data: rows, error: rowErr } = await db
      .from("evidence")
      .select("market_cell_id, payload, observed_at")
      .eq("tenant_id", input.tenantId)
      .in("market_cell_id", input.cellIds)
      // Quarantined evidence is evidence we have decided not to believe. Every
      // other consumer that treats this table as a market signal filters it
      // (`lib/signals/feeds.ts`), and this one did not — so a sibling desk's
      // withdrawn number widened, or set, the band another desk was shown.
      .eq("quarantined", false)
      .not("desk_id", "is", null)
      .neq("desk_id", input.deskId)
      .order("observed_at", { ascending: false })
      .limit(MAX_SIBLING_ROWS);
    if (rowErr) {
      return NONE(`sibling rows could not be read (${rowErr.message})`);
    }

    const warnings: string[] = [];
    if ((rows ?? []).length >= MAX_SIBLING_ROWS) {
      warnings.push(
        `sibling read hit its ${MAX_SIBLING_ROWS}-row cap — the bands below are built from ` +
        `the most recent rows only, not the whole picture`,
      );
    }

    // ONE CELL, ONE UNIT, ONE CURRENCY PER GROUP. The coarsener rejects a mixed
    // group, and grouping here is what makes that rejection mean something: a
    // signal that mixed two currencies could be differenced against a neighbour
    // to recover a single row.
    const groups = new Map<string, SiblingRow[]>();
    for (const r of rows ?? []) {
      const payload = (r.payload ?? {}) as Record<string, unknown>;
      const value = payload.value;
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      if (r.market_cell_id === null || r.market_cell_id === undefined) continue;
      const unit = typeof payload.unit === "string" ? payload.unit : null;
      const currency = typeof payload.currency === "string" ? payload.currency : null;
      const key = `${r.market_cell_id}|${unit ?? ""}|${currency ?? ""}`;
      const row: SiblingRow = {
        market_cell_id: r.market_cell_id as number,
        value,
        unit,
        currency,
        observed_at: String(r.observed_at),
      };
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }

    const signals: CoarsenedSignal[] = [];
    let withheld = 0;
    for (const group of groups.values()) {
      const signal = coarsenSiblingRows(group, { now: input.now, minRows });
      if (signal) signals.push(signal);
      else withheld++;
    }
    if (withheld > 0) {
      warnings.push(
        `${withheld} sibling group(s) were below the row floor and are withheld entirely — ` +
        `a partial hint is the leak this floor exists to prevent`,
      );
    }

    // Widest band last is not the ordering a desk wants; most rows first is.
    signals.sort((a, b) => b.n_rows - a.n_rows || String(a.market_cell_id).localeCompare(String(b.market_cell_id)));
    const shown = signals.slice(0, MAX_SIBLING_SIGNALS);
    if (signals.length > shown.length) {
      warnings.push(`${signals.length - shown.length} further sibling signal(s) not shown this turn`);
    }

    // THE BOUNDARY, on the assembled batch and not only per signal.
    //
    // HONESTLY: this cannot fire today, and saying so is the point. Every field
    // in a `CoarsenedSignal` is constructed by the coarsener from scratch, and
    // the coarsener already runs this on its own output — so on the current
    // shape there is no path by which an identity field reaches here. It is
    // kept because the thing it guards is a SHAPE, and shapes change: the day
    // someone adds a passthrough field to `CoarsenedSignal`, this is the line
    // that fails loudly instead of the prompt quietly gaining a desk id.
    //
    // It is not tested through this function, because a test that cannot fail
    // is worse than no test. `tests/siblings.test.ts` exercises the guard
    // directly on a payload that violates it, and says which of the two things
    // it is proving.
    assertNoIdentityFields(shown, "sibling_signals");

    return {
      signals: shown,
      reason: shown.length === 0 ? "no sibling group met the row floor" : null,
      warnings,
    };
  } catch (e) {
    return {
      signals: [],
      reason: `sibling layer unavailable (${(e as Error).message})`,
      warnings: [
        "sibling signals were dropped entirely rather than partially emitted — " +
        "a boundary failure here is silent when it happens and expensive when it ships",
      ],
    };
  }
}
