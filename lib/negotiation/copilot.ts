/**
 * The live negotiation copilot — one turn of flow 3 (SOW §3.3).
 *
 *   heard message → hot-path extract → verify vs engine + cell → leverage read
 *                 → priced options → persisted stage outcomes → answer
 *
 * The ONE model call is the extraction at the front. Everything after it is
 * deterministic code, and that split is the product: the desk is told what to
 * counter by arithmetic over a versioned engine run and a dated cell snapshot,
 * not by a model's sense of the room.
 *
 * Every stage is persisted with an id before the answer is returned, so the
 * chip a desk clicks in the UI resolves to the exact context_pack, engine
 * anchor and strategy that produced the number — the traceability chain of
 * §3.2, mechanically enforced rather than promised.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { recordOutcome } from "@/lib/chat/store";
import { extractHotQuote, type HotQuote } from "@/lib/pipeline/hot-path";
import { loadAnchors } from "./anchors";
import { basisKey } from "./basis";
import { readLeverage, type LeverageInputs, type LeverageRead } from "./leverage";
import { seatKey } from "./relationship";
import { priceOptions, type StrategyOptions } from "./options";
import { verifyQuote, unavailableMarket, type Verification } from "./verify";

export const COPILOT_VERSION = "negotiation-copilot-v1.0";

export interface CopilotInput {
  tenant_id: string;
  /** The counterparty's message, verbatim and untrusted. */
  message: string;
  negotiation_id?: string | null;
  thread_id?: string | null;
  source_message_id?: string | null;
  market_cell_id?: number | null;
  estimate_id?: string | null;
  imo?: number | null;
  counterparty_id?: string | null;
  /** Seat for this thread. Null blocks the strategy — deliberately. */
  acting_for: "charterer" | "owner" | "operator" | string | null;
  /** Deal context the leverage read needs; absent fields become `unknown`. */
  leverage?: Partial<Omit<LeverageInputs, "acting_for">>;
}

export interface CopilotResult {
  quote: HotQuote;
  quote_id: string | null;
  verification: Verification | null;
  leverage: LeverageRead;
  strategy: StrategyOptions;
  stage_outcome_ids: { context_pack?: string; leverage_read?: string; strategy?: string };
  /** Everything that could not be established. Never empty when something failed. */
  gaps: string[];
  latency_ms: number;
  copilot_version: string;
}

/**
 * Run one negotiation turn.
 *
 * Persistence failures degrade to a warning rather than losing the answer: the
 * desk is mid-negotiation and an un-cited counter beats no counter. The missing
 * citation is reported in `gaps` so nothing pretends to be traceable when it is
 * not.
 */
export async function runCopilotTurn(db: SupabaseClient, input: CopilotInput): Promise<CopilotResult> {
  const startedAt = Date.now();
  const gaps: string[] = [];
  const stage_outcome_ids: CopilotResult["stage_outcome_ids"] = {};

  // --- 1. hot-path extraction (the only model call) -------------------------
  const quote = await extractHotQuote(input.message);
  if (quote.degraded) gaps.push(quote.degraded);
  if (!quote.basis.known) {
    gaps.push(
      `rate basis unresolved (${quote.basis.gap ?? "not stated"}) — this rate will not ` +
      `aggregate into the market cell, and is not compared against one`,
    );
  }

  const unit = quote.unit ?? "usd_per_day";

  // --- 2. anchors: our engine run + the cell --------------------------------
  const anchors = await loadAnchors(db, {
    tenant_id: input.tenant_id,
    negotiation_id: input.negotiation_id ?? null,
    market_cell_id: input.market_cell_id ?? null,
    estimate_id: input.estimate_id ?? null,
    unit,
    basis_key: basisKey(quote.basis.basis),
  });
  if (anchors.engine_gap) gaps.push(anchors.engine_gap);

  // --- 3. verification ------------------------------------------------------
  const verification = anchors.engine
    ? verifyQuote(
        {
          value: quote.value,
          unit: quote.unit,
          basis: quote.basis.basis,
          basis_known: quote.basis.known,
          firmness: quote.firmness,
        },
        anchors.engine,
        anchors.market,
        input.acting_for,
      )
    : null;
  if (verification) gaps.push(...verification.gaps);

  // --- 4. behavioural read, from OUR OWN ladders ---------------------------
  const behaviour = input.counterparty_id
    ? await loadCounterpartyBehaviour(db, input.tenant_id, input.counterparty_id, input.acting_for)
    : { concession_rate: null, reply_median_hours: null, thin: true };
  if (input.counterparty_id && behaviour.thin) {
    gaps.push(
      "relationship notes for this counterparty are below the sample floor — the " +
      "expected-settle figure uses a default concession rate, not their measured one",
    );
  }

  const leverage = readLeverage({
    alternatives_count: input.leverage?.alternatives_count ?? null,
    days_to_laycan: input.leverage?.days_to_laycan ?? null,
    competing_cargoes: input.leverage?.competing_cargoes ?? null,
    cell_move_1w: input.leverage?.cell_move_1w ?? null,
    counterparty_concession_rate: behaviour.concession_rate,
    counterparty_reply_median_hours: behaviour.reply_median_hours,
    acting_for: input.acting_for,
  });

  // --- 5. priced options (pure arithmetic) ---------------------------------
  const strategy = verification
    ? priceOptions({
        verification,
        leverage,
        acting_for: input.acting_for,
        counterparty_opening: null,
        counterparty_concession_rate: behaviour.concession_rate,
      })
    : {
        options: [],
        direction: "undetermined" as const,
        engine_version: "unavailable",
        blocked: anchors.engine_gap ?? "no engine anchor for this deal",
      };
  // Only if it is not already there: the engine gap is pushed above and then
  // reused verbatim as `strategy.blocked`, so the desk saw the same blocking
  // reason twice.
  if (strategy.blocked && !gaps.includes(strategy.blocked)) gaps.push(strategy.blocked);

  // --- 6. persist the quote and the stage outcomes -------------------------
  const quote_id = await persistQuote(db, input, quote, gaps);

  if (input.thread_id) {
    const ctx = await tryRecord(db, input, "context_pack", {
      copilot_version: COPILOT_VERSION,
      quote_id,
      basis: quote.basis.basis,
      basis_known: quote.basis.known,
      engine: verification?.engine ?? null,
      market: verification?.market ?? anchors.market,
      verdict: verification?.verdict ?? "unverifiable",
      gaps,
    }, gaps);
    if (ctx) stage_outcome_ids.context_pack = ctx;

    const lev = await tryRecord(db, input, "leverage_read", {
      copilot_version: COPILOT_VERSION, ...leverage,
    }, gaps);
    if (lev) stage_outcome_ids.leverage_read = lev;

    const strat = await tryRecord(db, input, "strategy", {
      copilot_version: COPILOT_VERSION,
      direction: strategy.direction,
      blocked: strategy.blocked,
      engine_version: strategy.engine_version,
      options: strategy.options,
      // The chip must resolve to the evidence, so the strategy names its inputs.
      anchored_to: { context_pack: stage_outcome_ids.context_pack ?? null, quote_id },
    }, gaps);
    if (strat) {
      stage_outcome_ids.strategy = strat;
      strategy.stage_outcome_id = strat;
    }
  } else {
    gaps.push("no thread linked — stage outcomes not persisted, so these numbers are not citable");
  }

  return {
    quote, quote_id, verification, leverage, strategy, stage_outcome_ids, gaps,
    latency_ms: Date.now() - startedAt,
    copilot_version: COPILOT_VERSION,
  };
}

/**
 * @param actingFor The chair we are in. Notes are stored per seat (0041) because
 * "conceded" has no direction without one: the same ladder read from the
 * charterer's chair and the owner's says opposite things about who gave ground.
 * Reading without the seat was a `maybeSingle()` over what is now two rows —
 * which is a PostgREST error, not a row, so the copilot would have quietly
 * dropped ALL behavioural history for exactly the counterparties it knows best.
 */
async function loadCounterpartyBehaviour(
  db: SupabaseClient,
  tenantId: string,
  counterpartyId: string,
  actingFor: string | null,
): Promise<{ concession_rate: number | null; reply_median_hours: number | null; thin: boolean }> {
  const { data, error } = await db
    .from("relationship_notes")
    .select("derivation, thin")
    .eq("tenant_id", tenantId)
    .eq("counterparty_id", counterpartyId)
    // No cross-seat fallback. A note read from the other chair is not a weaker
    // signal about this negotiation, it is a wrong one — its opening premium
    // and concession rate are signed by the seat that produced them.
    .eq("acting_for", seatKey(actingFor))
    .maybeSingle();
  if (error || !data) return { concession_rate: null, reply_median_hours: null, thin: true };

  const d = (data.derivation ?? {}) as Record<string, unknown>;
  const thin = Boolean(data.thin);
  return {
    // A thin row yields NO behavioural numbers. The row exists, but quoting a
    // concession rate fitted on two deals is exactly how a coincidence becomes
    // "they always concede 4%" at a desk.
    concession_rate: thin ? null : (typeof d.concession_rate === "number" ? d.concession_rate : null),
    reply_median_hours: thin ? null : (typeof d.reply_median_hours === "number" ? d.reply_median_hours : null),
    thin,
  };
}

async function persistQuote(
  db: SupabaseClient,
  input: CopilotInput,
  quote: HotQuote,
  gaps: string[],
): Promise<string | null> {
  const { data, error } = await db
    .from("quote_indications")
    .insert({
      tenant_id: input.tenant_id,
      negotiation_id: input.negotiation_id ?? null,
      thread_id: input.thread_id ?? null,
      source_message_id: input.source_message_id ?? null,
      imo: input.imo ?? null,
      // A basis-unknown quote carries NO cell link, so it cannot be swept into
      // aggregation by a later join that forgets to check the flag.
      market_cell_id: quote.basis.known ? input.market_cell_id ?? null : null,
      rate: { value: quote.value, unit: quote.unit, currency: quote.currency },
      rate_basis: quote.basis.basis,
      basis_known: quote.basis.known,
      basis_gap: quote.basis.gap,
      firmness: quote.firmness,
      quoted_by: quote.quoted_by,
      extractor_version: quote.extractor_version,
      model_id: quote.model_id,
      confidence: quote.confidence,
      latency_ms: quote.latency_ms,
    })
    .select("id")
    .single();

  if (error) {
    gaps.push(`quote not recorded (${error.message}) — the ladder will be missing this round`);
    return null;
  }
  return data.id as string;
}

async function tryRecord(
  db: SupabaseClient,
  input: CopilotInput,
  kind: "context_pack" | "leverage_read" | "strategy",
  payload: Record<string, unknown>,
  gaps: string[],
): Promise<string | null> {
  try {
    const row = await recordOutcome(db, {
      tenant_id: input.tenant_id,
      thread_id: input.thread_id ?? null,
      kind,
      payload,
    });
    return row.id;
  } catch (e) {
    gaps.push(`${kind} not persisted (${(e as Error).message}) — this answer is not citable`);
    return null;
  }
}
