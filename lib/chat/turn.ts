/**
 * One turn, end to end: persist → compact → assemble.
 *
 * The ordering is the design. Compaction runs BEFORE assembly so the window is
 * built from state that already absorbed the older turns; running it after
 * would assemble a window, then change what the window was supposed to say.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
assembleContext, ASSEMBLER_VERSION, minimumBudgetTokens } from "./assembler";
import {
  closeSeatQuestion, compactThread, raiseSeatQuestion, releasePins,
  type ConservationReport,
} from "./compaction";
import { inferSeat, SEAT_MIN_TURNS } from "./seat";
import {
  SYSTEM_LAYER, renderCurrentUnits, renderOutcomeUnits,
  renderProfileDigest, renderedRetrievedText, renderedTurnText,
  renderSiblingUnits, renderStateUnits, renderTurnUnits,
} from "./prompt";
import { loadSiblingSignals } from "./siblings";
import { runSourcingLoop, type SourcingLoopInput, type SourcingLoopResult } from "@/lib/copilot/runner";
import { turnUsageSpendTotal, TASK_TOKEN_BUDGET } from "./budget";
import type { ModelUsage } from "@/lib/openrouter";
import type { CapabilityResult } from "@/lib/copilot/registry";
import { COPILOT_PROMPTS_VERSION } from "@/lib/copilot/prompts";
import { generateReply, type AssistantReply } from "./reply";
import { recordOpsIncident } from "@/lib/ops/incidents";
import {
  appendMessage, getThread, loadBacklogSince, loadOutcomes, loadRecentTurns,
  loadState, loadTurnsByIds, recordAssembly, saveState, type TurnCursor,
  recordOutcome,
} from "./store";
import type { AssembledContext, ChatMessage, ClientProfileDigest, ThreadState } from "./types";

/**
 * How many recent EXCHANGES stay verbatim and are never compacted.
 *
 * Compaction is lossy about *phrasing* even when it is lossless about
 * obligations, and the last few turns are where phrasing still carries meaning
 * ("no, the other one"). Anything older has had its obligations extracted and
 * is better served by typed state.
 *
 * Counted in EXCHANGES rather than messages because the transcript now
 * alternates. When the assistant reply was added, a flat 6-message tail
 * silently became 3 user turns plus 3 replies — halving the desk's own recent
 * words without anything appearing to change. An exchange is a user turn and
 * its answer, which is what "the last few turns" was always meant to mean.
 */
export const VERBATIM_TAIL_EXCHANGES = 6;

/** Messages fetched for the tail: one user turn plus one reply per exchange. */
export const VERBATIM_TAIL = VERBATIM_TAIL_EXCHANGES * 2;

/**
 * Obligation count past which a thread is too big to assemble comfortably.
 *
 * The state layer is `neverDrop`, so obligations accumulate into the prompt
 * without bound — a 500-turn negotiation can push the window past its budget on
 * constraints alone. There is no safe automatic remedy: silently dropping the
 * oldest constraint is exactly the failure the append-only rule exists to
 * prevent. So the backstop is a LOUD WARNING and a human remedy (split the
 * thread, or close obligations that no longer apply), never a quiet trim.
 */
export const STATE_PRESSURE_THRESHOLD = 120;

/** The caller asked for a window too small to be assembled honestly. */
export class BudgetTooSmallError extends Error {
  constructor(asked: number, floor: number) {
    super(
      `budget_tokens ${asked} is below the floor of ${floor} for this thread — the system ` +
      `prompt and profile digest are contractual, and declaring what was dropped is not ` +
      `optional. Nothing was written.`,
    );
    this.name = "BudgetTooSmallError";
  }
}


/**
 * Pinned-turn count past which the thread needs human attention.
 *
 * Pins are the safe outcome for a turn the extractor could not type, but they
 * are retained by REFERENCE — beyond what the window can hold they are declared
 * and retrievable rather than present. A large number means the extractor is
 * missing this desk's phrasing, which is a recall bug worth knowing about, not
 * something to silently absorb.
 */
export const PIN_PRESSURE_THRESHOLD = 60;

/**
 * How many pinned turns are fetched per turn.
 *
 * loadTurnsByIds builds an `in.(...)` filter, which travels in the URL. An
 * uncapped pin list on a long thread produced a request line of tens of KB —
 * PostgREST rejects it, every subsequent turn 500s, and the thread is bricked
 * permanently because the pin list only ever grows. Newest pins are the ones
 * most likely to matter; older ones stay in `pinned_message_ids` and remain
 * retrievable by id.
 */
export const PIN_LOAD_LIMIT = 40;

/**
 * Hard ceiling on the stored pin list. Past this the OLDEST pointers are
 * dropped — the turns themselves remain in chat_messages, so this loses a
 * pointer, not data, and it is reported.
 */
export const PIN_STORE_LIMIT = 500;

/**
 * Slack in the budget floor for the one state item that can appear AFTER it is
 * computed.
 *
 * The floor is measured on the compacted state, before the write. Everything
 * after it either shrinks state (`releasePins`) or adds exactly one open
 * question — the seat ask, raised when inference will not settle `acting_for`.
 * That question renders as one obligation line in a `neverDrop` layer, so
 * without an allowance the floor would be short by precisely one unit on the
 * first turn of every thread that cannot name its seat, which is a common turn
 * rather than an exotic one.
 *
 * Deliberately generous: an over-estimate refuses a budget that would just have
 * fitted, which is visible and arguable; an under-estimate is the silent
 * overrun this whole check exists to prevent.
 */
export const SEAT_QUESTION_ALLOWANCE = 120;

export interface TurnResult {
  message: ChatMessage;
  state: ThreadState;
  context: AssembledContext;
  conservation: ConservationReport;
  /**
   * The assistant's answer, or null when generation was unavailable.
   *
   * ONE branch for the caller: render `reply.text` when present, otherwise show
   * the assembled state as before. Everything else in this result is unchanged
   * by generation, so a null reply degrades the surface rather than breaking it.
   */
  reply: AssistantReply | null;
  /** Whether the assistant turn reached the transcript. */
  assistant_message_id: string | null;
  /**
   * X12.6's degrade signal: the sourcing loop fell back to memory-only this
   * turn (planner unavailable/failed). The chat-turn heartbeat writes this
   * into worker_runs — the copilot_degraded detector reads the fallback rate
   * from it, NOT from reply presence (a planner outage with a healthy reply
   * path is the incident it exists to see).
   */
  sourcing_degraded: boolean;
  warnings: string[];
}

/** `outcome_ids` is a uuid[]; a model-invented citation must not break the insert. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: string): boolean => UUID_RE.test(s);

async function loadProfileDigest(
  db: SupabaseClient,
  tenantId: string,
  deskId: string | null,
): Promise<ClientProfileDigest | null> {
  if (!deskId) return null;
  const { data, error } = await db
    .from("client_profiles")
    .select("desk_id, lanes, cargoes, active_inquiries, watched_ports, watched_cells, vocabulary")
    .eq("tenant_id", tenantId)
    .eq("desk_id", deskId)
    .maybeSingle();
  if (error || !data) return null;
  return {
    desk_id: data.desk_id,
    lanes: (data.lanes as ClientProfileDigest["lanes"]) ?? [],
    cargoes: (data.cargoes as string[]) ?? [],
    active_inquiries: (data.active_inquiries as ClientProfileDigest["active_inquiries"]) ?? [],
    watched_ports: (data.watched_ports as string[]) ?? [],
    watched_cells: (data.watched_cells as number[]) ?? [],
    vocabulary: (data.vocabulary as Record<string, string>) ?? {},
  };
}

/** Everything the later phases need — the X42.18 chained turn runs this once
 *  in the PLAN hop and re-derives it (read-only) in the COMPOSE hop. */
export interface TurnPrep {
  thread: NonNullable<Awaited<ReturnType<typeof getThread>>>;
  profile: ClientProfileDigest | null;
  state: ThreadState;
  outcomes: Awaited<ReturnType<typeof loadOutcomes>>;
  tailBefore: ChatMessage[];
  tail: ChatMessage[];
  verbatim: ChatMessage[];
  unconserved: Set<string>;
  siblings: Awaited<ReturnType<typeof loadSiblingSignals>>;
  message: ChatMessage;
  conservation: ConservationReport;
  warnings: string[];
  budgetExhausted: boolean;
  spendBefore: number;
  sourcingOff: boolean;
  inspectSkipsSourcing: boolean;
}

/**
 * The turn's first half: persist the ask, compact, infer the seat, gather the
 * window's inputs. Extracted for X42.18 — the chained turn's PLAN hop runs
 * this, then plans; the COMPOSE hop re-runs it read-only
 * (`existingMessageId` + `skipSeatInference`) so the window the reply is
 * composed over sees the chain's own persisted outcomes.
 *
 * @param db An RLS-SCOPED client for the caller (see lib/read-auth.ts), not the
 *   service-role client. Conversation memory is private-plane data, so the
 *   database — not this function — is the last line of tenant isolation. The
 *   explicit tenant filters in store.ts are then defence in depth rather than
 *   the only defence.
 */
export async function prepareTurn(
  db: SupabaseClient,
  input: {
    tenant_id: string;
    thread_id: string;
    user_message: string;
    retrieved?: { id: string; kind: string; text: string; weight?: number }[];
    budget_tokens?: number;
    skip_reply?: boolean;
    sourcing?: boolean;
  },
  opts?: {
    /** the ask is already persisted (a chain's later hops) — find it, never re-append */
    existingMessageId?: string;
    /** the PLAN hop already ran the one-seat-inference-per-thread allowance */
    skipSeatInference?: boolean;
  },
): Promise<TurnPrep> {
  const warnings: string[] = [];

  const thread = await getThread(db, input.tenant_id, input.thread_id);
  if (!thread) throw new Error(`thread ${input.thread_id} not found for this tenant`);

  // REFUSE BEFORE THE FIRST WRITE.
  //
  // Assembly happens at the end of the turn, so a budget it cannot satisfy used
  // to throw only after the user message was persisted and the compaction cursor
  // had advanced: the caller got a "bad request" and no message id, while the
  // transcript had grown. Repeat the call and the thread fills with turns that
  // failed. Both reads below are reads, so the answer costs nothing but latency.
  const profile = await loadProfileDigest(db, input.tenant_id, thread.desk_id);
  const state = await loadState(db, input.tenant_id, input.thread_id);

  // Everything the cursor has not yet absorbed. The cursor stores a message id;
  // resolve it to a timestamp so the range read is index-friendly.
  let cursor: TurnCursor | null = null;
  if (state.compacted_through_message_id) {
    const { data } = await db
      .from("chat_messages")
      .select("created_at")
      .eq("tenant_id", input.tenant_id)
      .eq("thread_id", input.thread_id)
      .eq("id", state.compacted_through_message_id)
      .maybeSingle();
    const at = (data?.created_at as string) ?? null;
    if (at) cursor = { created_at: at, id: state.compacted_through_message_id };
  }

  // Two reads with different jobs: the backlog is what the cursor still has to
  // absorb (oldest-first, so it can never skip), and the tail is what the window
  // shows verbatim (newest). On a short thread they overlap, which is why the
  // tail is subtracted from the backlog rather than sliced off the end of it —
  // slicing assumed the two reads were the same list, and on a long thread they
  // are not.
  //
  // ALL OF THIS RUNS BEFORE THE WRITE, and that is the point. `compactThread`
  // folds the backlog INTO state and is append-only, so `state` here and the
  // state the window is built from are different sizes — and the budget floor
  // below is measured on the `state` layer, which is `neverDrop` and therefore
  // overruns its cap rather than dropping. Measuring the floor on the
  // pre-compaction state under-reported it by a factor of eleven on a thread
  // with one pasted questionnaire in the backlog: the caller passed exactly the
  // number it was given and still blew the budget, which is the defect this
  // check exists to prevent, one turn later.
  const backlog = await loadBacklogSince(db, input.tenant_id, input.thread_id, cursor);
  const tailBefore = await loadRecentTurns(db, input.tenant_id, input.thread_id, VERBATIM_TAIL);
  const outcomes = await loadOutcomes(db, input.tenant_id, input.thread_id);

  // X21.7: the ONE thinking budget. The ledger is the thread's own outcome
  // history — every prior turn's recorded vendor tokens. At or past the
  // budget the sourcing loop does not run: the desk gets the memory answer
  // and the exhaustion NAMED, never a silently smaller search. Loops bound
  // themselves by construction — every rework would have spent from this.
  const spendBefore = await turnUsageSpendTotal(db, input.tenant_id, input.thread_id);
  const budgetExhausted = spendBefore >= TASK_TOKEN_BUDGET;
  if (budgetExhausted && input.skip_reply !== true) {
    warnings.push(
      `TASK THINKING BUDGET EXHAUSTED: ${spendBefore.toLocaleString()} of ${TASK_TOKEN_BUDGET.toLocaleString()} vendor-billed tokens spent on this thread (planner + composer seats; capability-internal model calls are outside this meter, so the true figure is higher) — ` +
      `answering from memory with the exhaustion named, never silently. The desk may extend the budget with the price shown.`,
    );
  }

  // The tail AS IT WILL BE. This message takes the newest verbatim slot, so the
  // oldest current occupant falls out of the tail and becomes foldable — which
  // is why the tail is modelled with one slot reserved rather than read again
  // afterwards. Reading it again would cost a query AND still be measured after
  // the write it is meant to precede.
  const tailIds = new Set(tailBefore.slice(-(VERBATIM_TAIL - 1)).map((t) => t.id));
  const foldable = backlog.filter((t) => !tailIds.has(t.id));

  const compaction = compactThread(state, foldable, outcomes);

  if (input.budget_tokens !== undefined) {
    // THE `neverDrop` LAYERS ARE PART OF THE FLOOR, not just the fixed two.
    // `state` and `current` overrun their caps rather than drop an obligation,
    // so a floor that ignored them was answerable-in-principle and wrong in
    // practice.
    //
    // Measured on `compaction.state` — what the window will actually be built
    // from. Everything between here and assembly either shrinks state
    // (`releasePins`) or adds at most the one seat question below, which is what
    // `SEAT_QUESTION_ALLOWANCE` covers.
    //
    // A placeholder message id of a real uuid's LENGTH, because the excerpt form
    // prints it and the id does not exist yet — a shorter stand-in would make
    // the floor smaller than what the assembler goes on to spend, which is the
    // same defect one size down.
    const floor = minimumBudgetTokens(SYSTEM_LAYER, renderProfileDigest(profile), {
      state: renderStateUnits(compaction.state),
      current: renderCurrentUnits(
        input.user_message, input.retrieved, "00000000-0000-4000-8000-000000000000",
      ),
    }) + SEAT_QUESTION_ALLOWANCE;
    if (input.budget_tokens < floor) {
      throw new BudgetTooSmallError(input.budget_tokens, floor);
    }
  }

  // Idempotency (2026-07-29, the detached-turn era): the proxy/worker split
  // makes client RETRIES routine — a 202 "accepted", a slow answer, a tab
  // reopened and resent. An identical user turn re-submitted inside the
  // window reuses the existing row instead of double-persisting: the
  // transcript never shows the same ask twice, compaction never folds it
  // twice. Exact content + the thread's own newest user turn + 120 s.
  //
  // X42.18: a chain's later hops pass `existingMessageId` — the ask was
  // persisted by the PLAN hop, possibly LONGER than 120 s ago (the chain's
  // own hops must never trip the dedupe window into re-appending).
  const DEDUPE_WINDOW_MS = 120_000;
  const lastUserTurn = tailBefore.length > 0 && tailBefore[tailBefore.length - 1].role === "user"
    ? tailBefore[tailBefore.length - 1]
    : null;
  let message: ChatMessage;
  if (opts?.existingMessageId) {
    const found = [...tailBefore, ...backlog].find((t) => t.id === opts.existingMessageId) ?? null;
    if (!found) throw new Error(`chain hop: the turn's ask ${opts.existingMessageId} is not in the transcript — the chain state is corrupt, compose must not guess`);
    message = found;
  } else {
    message = lastUserTurn != null &&
      lastUserTurn.content === input.user_message &&
      Date.now() - Date.parse(lastUserTurn.created_at) < DEDUPE_WINDOW_MS
      ? lastUserTurn
      : await appendMessage(db, {
          tenant_id: input.tenant_id,
          thread_id: input.thread_id,
          role: "user",
          content: input.user_message,
        });
  }
  if (!opts?.existingMessageId && message === lastUserTurn) {
    warnings.push("identical turn inside 120 s — reused, not double-persisted (a retry is not a new ask)");
  }
  // a deduped or chain-carried message is already the tail's last entry —
  // appending it again would show the same turn twice in the window
  const tail = message === lastUserTurn || opts?.existingMessageId ? tailBefore : [...tailBefore, message].slice(-VERBATIM_TAIL);

  if (foldable.length > 0) {
    try {
      await saveState(db, input.tenant_id, compaction.state);
    } catch (e) {
      // The append-only trigger firing means compaction tried to drop an
      // obligation. Never "recover" by pruning — carry the turns verbatim and
      // surface it, because a state write that silently shrank is the failure.
      warnings.push(`thread_state not saved (${(e as Error).message}); turns kept verbatim this turn`);
    }
  }

  // Pinned turns from EARLIER batches must come back into the window — they are
  // behind the cursor now, so nothing else would fetch them. Re-check them
  // first: a pin whose content has since been captured in state can be released.
  const tailIds2 = new Set(tail.map((t) => t.id));
  const olderPins = compaction.state.pinned_message_ids.filter(
    (id) => !tailIds2.has(id) && !compaction.keep_verbatim.some((t) => t.id === id),
  );
  // Newest first, capped: the URL this builds is bounded, and the cap is
  // declared below rather than silently swallowing the remainder.
  const loadablePins = olderPins.slice(-PIN_LOAD_LIMIT);
  if (olderPins.length > loadablePins.length) {
    warnings.push(
      `${olderPins.length - loadablePins.length} older pinned turn(s) not loaded this turn ` +
      `(cap ${PIN_LOAD_LIMIT}) — still pinned and retrievable by id`,
    );
  }
  const pinnedTurns = await loadTurnsByIds(db, input.tenant_id, input.thread_id, loadablePins);
  const { state: afterRelease, released } = releasePins(compaction.state, pinnedTurns, outcomes);
  if (released.length > 0) {
    try {
      await saveState(db, input.tenant_id, afterRelease);
    } catch (e) {
      warnings.push(`pin release not saved (${(e as Error).message})`);
    }
  }
  const releasedSet = new Set(released);
  const stillPinned = pinnedTurns.filter((t) => !releasedSet.has(t.id));

  let finalState = afterRelease;

  // Seat inference: at most ONCE per thread, and never over a seat a human set.
  // It is the single place a model touches conversation memory; the result is
  // marked UNCONFIRMED in the window until the desk confirms or corrects it.
  // X42.18: the PLAN hop owns this allowance — the COMPOSE hop's read-only
  // re-prep skips it (skipSeatInference), or the same ambiguous thread would
  // pay the escalation twice per turn.
  if (
    !opts?.skipSeatInference &&
    finalState.acting_for === null &&
    finalState.acting_for_provenance === null &&
    tail.length >= SEAT_MIN_TURNS
  ) {
    const seat = await inferSeat(tail);
    if (seat.acting_for && seat.provenance) {
      finalState = closeSeatQuestion(
        { ...finalState, acting_for: seat.acting_for, acting_for_provenance: seat.provenance },
        message.id,
      );
    } else if (seat.ask) {
      // Inference did not settle it, so ASK rather than leaving the seat null.
      // A null seat is not neutral — there is no neutral estimate, and every
      // verdict downstream would be given without a side.
      finalState = raiseSeatQuestion(finalState, seat.ask, message.id);
      warnings.push(`acting_for unresolved — asking the desk (${seat.reason ?? "no reason given"})`);
    } else if (seat.reason) {
      warnings.push(`acting_for left unset — ${seat.reason}`);
    }

    try {
      await saveState(db, input.tenant_id, finalState);
    } catch (e) {
      warnings.push(`seat state not saved (${(e as Error).message})`);
    }
  } else if (finalState.acting_for) {
    // A seat arrived by any route (user tap, earlier inference) closes the ask.
    const closed = closeSeatQuestion(finalState, message.id);
    if (closed !== finalState) {
      finalState = closed;
      try {
        await saveState(db, input.tenant_id, finalState);
      } catch (e) {
        warnings.push(`seat question not closed (${(e as Error).message})`);
      }
    }
  }
  if (finalState.pinned_message_ids.length > PIN_STORE_LIMIT) {
    const overflow = finalState.pinned_message_ids.length - PIN_STORE_LIMIT;
    finalState = {
      ...finalState,
      pinned_message_ids: finalState.pinned_message_ids.slice(-PIN_STORE_LIMIT),
    };
    warnings.push(
      `${overflow} oldest pin pointer(s) dropped at the ${PIN_STORE_LIMIT} ceiling — ` +
      `those turns remain in chat_messages and are retrievable, but are no longer ` +
      `automatically re-offered to the window. Split this thread.`,
    );
    try {
      await saveState(db, input.tenant_id, finalState);
    } catch (e) {
      warnings.push(`pin trim not saved (${(e as Error).message})`);
    }
  }

  const verbatim = [...stillPinned, ...compaction.keep_verbatim, ...tail]
    .filter((t, i, a) => a.findIndex((x) => x.id === t.id) === i);

  // Turns the conservation check refused to fold hold the only copy of
  // something. The assembler must know, so it can protect them ahead of
  // ordinary recent turns.
  const unconserved = new Set([
    ...compaction.report.kept_verbatim_message_ids,
    ...stillPinned.map((t) => t.id),
  ]);

  // DESK VISIBILITY LAYER 2 — fetched here, server-side, and nowhere else.
  //
  // `input.retrieved` is request-supplied and always has been. That is right
  // for a desk's own documents and wrong for this: a caller who could hand in a
  // "sibling signal" could hand in a raw one, or claim sibling provenance for
  // anything at all. So the lane is fetched, gated and coarsened inside the
  // turn — `loadSiblingSignals` consults `desk_sees_siblings` (0027, absent row
  // = OFF) before it reads a single sibling row, and returns bands.
  //
  // The reader is THIS THREAD'S desk. A thread with no desk gets nothing, which
  // is also what every thread created before 0032 gets.
  const siblings = await loadSiblingSignals(db, {
    tenantId: input.tenant_id,
    deskId: thread.desk_id,
    cellIds: profile?.watched_cells ?? [],
    now: new Date(),
  });
  warnings.push(...siblings.warnings);

  // X42.18: the sourcing-off decision belongs to the prep — the PLAN hop
  // reads it to skip straight to COMPOSE (budget exhausted, inspection, no
  // key, an empty ask).
  const sourcingOff =
    budgetExhausted || // X21.7 — the budget spent, sourcing stays off; the exhaustion is named above
    input.sourcing === false ||
    input.skip_reply === true ||
    !process.env.OPENROUTER_API_KEY ||
    !input.user_message.trim();
  const sourcingRequested = input.sourcing === undefined || input.sourcing === true;
  const inspectSkipsSourcing =
    input.skip_reply === true &&
    sourcingRequested &&
    !!process.env.OPENROUTER_API_KEY &&
    input.user_message.trim().length > 0;
  if (inspectSkipsSourcing) {
    warnings.push("inspect mode: the sourcing loop did not run — the window is memory-only by request, not what a live turn would show");
  }

  return {
    thread, profile, state: finalState, outcomes, tailBefore, tail, verbatim, unconserved,
    siblings, message, conservation: compaction.report, warnings,
    budgetExhausted, spendBefore, sourcingOff, inspectSkipsSourcing,
  };
}

/**
 * One turn, end to end, in ONE invocation — the legacy/dev shape (no
 * INGEST_WEBHOOK_SECRET) and the reference behavior the chained turn
 * (X42.18, lib/chat/chain.ts) reproduces across hops: prepareTurn → the
 * sourcing loop → finalizeTurn.
 */
export async function runTurn(
  db: SupabaseClient,
  input: {
    tenant_id: string;
    thread_id: string;
    user_message: string;
    retrieved?: { id: string; kind: string; text: string; weight?: number }[];
    budget_tokens?: number;
    /**
     * Skip generation and return assembly only. The assembled window is the
     * auditable half of F14 and is worth being able to inspect on its own —
     * this is how you see exactly what the model WOULD have been given.
     */
    skip_reply?: boolean;
    /**
     * X12: the sourcing loop (plan → execute → outcomes) runs by default on
     * every turn. Pass `sourcing: false` for memory-only turns (inspection,
     * tests, a caller that sources its own retrieved units). The loop needs
     * OPENROUTER_API_KEY and skips itself quietly without it — the same
     * degrade posture as the reply path.
     */
    sourcing?: boolean;
  },
): Promise<TurnResult> {
  const prep = await prepareTurn(db, input);
  const { warnings } = prep;

  // --- X12 sourcing loop: plan → execute → outcomes, into the retrieved socket
  //
  // THE TURN'S TIME ARITHMETIC, in one place (X20.2 — the 25 s→90 s history
  // shows this class recurs): the platform ceiling is 300 s (maxDuration).
  // Inside it: planner (PLANNER_TIMEOUT_MS) + capability execution
  // (capabilityTimeoutMs each) + compose (reply 270 s + 280 s wrapper) +
  // the DB writes that follow. Raising ONE budget silently starves the
  // others — before touching any of them, check the sum here. THIS SUM IS
  // WHY X42.18 CHAINS THE TURN: the worker route runs hops, each with its
  // own fresh 300 s, and this monolith remains for the no-secret dev path.
  // Additive and degrade-safe: no OPENROUTER_API_KEY means no planner (same
  // posture as the reply path), and any loop failure lands as a warning with
  // the memory path intact — the sourcing loop can ADD units and outcomes,
  // never subtract what the memory layer assembled. skip_reply inspects
  // assembly only; skip_sourcing inspects memory without the planner.
  let sourcing: SourcingLoopResult | null = null;
  if (!prep.sourcingOff) {
    try {
      sourcing = await runSourcingLoop({
        db,
        tenantId: input.tenant_id,
        threadId: input.thread_id,
        deskId: prep.thread.desk_id ?? null,
        userMessage: input.user_message,
        windowSummary: turnWindowSummary(prep),
        priorOutcomes: prep.outcomes,
        threadIsPrivate: (prep.thread as { private?: boolean }).private ?? false,
        linkedRefs: (prep.thread.linked_refs ?? null) as SourcingLoopInput["linkedRefs"],
        now: new Date(),
      });
      if (sourcing.degraded) warnings.push(`copilot sourcing degraded — memory-only answer (${sourcing.degraded.reason})`);
      for (const w of sourcing.warnings) warnings.push(`sourcing: ${w}`);
    } catch (e) {
      warnings.push(`sourcing loop failed and was skipped (the memory path is intact): ${(e as Error).message}`);
      sourcing = null;
    }
  }
  return finalizeTurn(db, input, prep, sourcing);
}

/** The window summary the planner sees — one definition, shared by the
 *  monolith and the chain's PLAN hop. */
export function turnWindowSummary(prep: TurnPrep): string {
  return [
    renderProfileDigest(prep.profile),
    `recent thread tail:\n${prep.tailBefore.slice(-3).map((t) => `${t.role}: ${renderedTurnText(t.role, t.content).slice(0, 240)}`).join("\n")}`,
  ].filter(Boolean).join("\n");
}

/**
 * The turn's second half: assemble the window, generate + persist the reply,
 * write the usage ledger. The monolith calls it with the sourcing loop's
 * result; the chain's COMPOSE hop calls it with the sourcing state
 * reconstructed from the chain's persisted outcomes (X42.18).
 */
export async function finalizeTurn(
  db: SupabaseClient,
  input: {
    tenant_id: string;
    thread_id: string;
    user_message: string;
    retrieved?: { id: string; kind: string; text: string; weight?: number }[];
    budget_tokens?: number;
    skip_reply?: boolean;
    sourcing?: boolean;
  },
  prep: TurnPrep,
  sourcing: SourcingLoopResult | null,
  chain?: { turn_id: string; hops: number; started_at: string },
): Promise<TurnResult> {
  const { warnings, message, outcomes, thread, budgetExhausted, spendBefore, verbatim, unconserved, profile, siblings } = prep;
  const finalState = prep.state;

  // X21.3(b): auto-linking — every capability result carrying an entity id
  // fills the thread's EMPTY linked_refs slots, so deal-linkage builds itself.
  // Existing links are never overwritten; a failed write is a warning, never a
  // lost turn. A P&C-flagged thread is NEVER auto-linked (X11/round fixture
  // lesson). In the chain this runs in the COMPOSE hop over the reconstructed
  // results — same position relative to assembly, same semantics.
  if (sourcing) {
    try {
      const isPrivate = (thread as { private?: boolean }).private ?? false;
      const detected = isPrivate ? {} : detectLinkedRefs(sourcing.results);
      const cur = (thread.linked_refs ?? {}) as Record<string, unknown>;
      const fill: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(detected)) {
        if (v != null && (cur[k] == null)) fill[k] = v;
      }
      if (Object.keys(fill).length > 0) {
        // re-read before writing: the thread row was loaded BEFORE the
        // sourcing loop ran (seconds of race window) — merging into the
        // FRESH refs keeps another turn's or a desk PATCH's links intact
        const { data: fresh, error: freshErr } = await db.from("chat_threads")
          .select("linked_refs").eq("id", input.thread_id).eq("tenant_id", input.tenant_id).maybeSingle();
        if (freshErr) {
          warnings.push(`auto-link re-read failed (${freshErr.message}) — linked_refs unchanged`);
        } else if (fresh == null) {
          warnings.push("auto-link re-read found no thread — linked_refs unchanged (never claimed)");
        } else {
          const freshRefs = ((fresh?.linked_refs ?? {}) as Record<string, unknown>);
          const stillEmpty = Object.fromEntries(Object.entries(fill).filter(([k]) => freshRefs[k] == null));
          if (Object.keys(stillEmpty).length > 0) {
            const { error: linkErr } = await db.from("chat_threads")
              .update({ linked_refs: { ...freshRefs, ...stillEmpty } })
              .eq("id", input.thread_id)
              .eq("tenant_id", input.tenant_id);
            if (linkErr) warnings.push(`auto-link write failed (${linkErr.message}) — linked_refs unchanged`);
            else warnings.push(`auto-linked this thread to ${Object.keys(stillEmpty).join(", ")} (from the results — empty slots only, nothing overwritten)`);
          }
        }
      }
    } catch (e) {
      warnings.push(`auto-link failed (${(e as Error).message}) — the turn is unaffected`);
    }
  }
  const sourcedRetrieved = sourcing?.retrieved ?? [];
  // The loop's outcomes are citable THIS turn: plans, packs, engine runs,
  // candidate sets, drafts — across a replan too (the runner returns the full
  // list; a reassigned id used to orphan real citations as forged provenance).
  const sourcingOutcomeIds = new Set<string>(sourcing?.outcomeIds ?? []);

  const context = assembleContext({
    system: SYSTEM_LAYER,
    profile: renderProfileDigest(profile),
    state: renderStateUnits(finalState),
    outcomes: renderOutcomeUnits(outcomes),
    turns: renderTurnUnits(verbatim, unconserved),
    current: renderCurrentUnits(input.user_message, [...(input.retrieved ?? []), ...sourcedRetrieved], message.id),
    siblings: renderSiblingUnits(siblings.signals),
    budgetTokens: input.budget_tokens,
  });

  // Belt and braces: if one was dropped regardless, that is the composition
  // failure — uncaptured in state AND absent from the window. Say so loudly
  // rather than letting a generic "omitted" marker carry it.
  // `degraded_to !== "full"` — NOT `=== null`. renderTurnUnits always offers a
  // `ref` form, so a turn that will not fit lands at "ref", never at null: the
  // earlier `=== null` filter was unreachable and the warning never fired while
  // the turn's only copy of a number quietly left the window.
  const droppedUnconserved = context.elisions.filter(
    (e) => e.degraded_to !== "full" && unconserved.has(e.id),
  );
  if (droppedUnconserved.length > 0) {
    warnings.push(
      `${droppedUnconserved.length} turn(s) dropped for budget that are NOT captured in thread_state ` +
      `(${droppedUnconserved.map((e) => e.id).join(", ")}) — retrieve by id before answering`,
    );
  }

  const telemetryWarning = await recordAssembly(db, {
    tenant_id: input.tenant_id,
    thread_id: input.thread_id,
    message_id: message.id,
    context,
  });
  if (telemetryWarning) warnings.push(telemetryWarning);

  const obligations =
    finalState.constraints.length +
    finalState.decisions.length +
    finalState.commitments.length;
  if (obligations > STATE_PRESSURE_THRESHOLD) {
    warnings.push(
      `thread carries ${obligations} append-only obligations (threshold ${STATE_PRESSURE_THRESHOLD}); ` +
      `the state layer will overrun its budget rather than drop any. Split the thread or close ` +
      `obligations that no longer apply.`,
    );
  }

  if (finalState.pinned_message_ids.length > PIN_PRESSURE_THRESHOLD) {
    warnings.push(
      `${finalState.pinned_message_ids.length} turns are pinned verbatim ` +
      `(threshold ${PIN_PRESSURE_THRESHOLD}) — the extractor could not type them, so they are ` +
      `carried by reference and only the highest-weighted fit the window. Widen the ` +
      `extraction patterns for this desk's phrasing.`,
    );
  }

  if (context.used_tokens > context.budget_tokens) {
    warnings.push(
      `assembled ${context.used_tokens} tokens over a ${context.budget_tokens} budget — ` +
      `an obligation-bearing layer overran rather than drop content (assembler ${ASSEMBLER_VERSION})`,
    );
  }

  // --- the assistant's turn -------------------------------------------------
  // Generation runs LAST, on the finished window, and its failure cannot cost
  // the caller the memory work above.
  let reply: AssistantReply | null = null;
  let replyUsage: ModelUsage | null = null;
  let assistant_message_id: string | null = null;
  const outcomeIds = new Set([...outcomes.map((o) => o.id), ...sourcingOutcomeIds]);

  if (!input.skip_reply && sourcing?.clarify) {
    // X12.3: exactly one question, never both — the plan asked instead of
    // fetching, and the answer to give IS the question. Cited to the plan
    // outcome so the desk can see why it was asked.
    reply = {
      text: sourcing.clarify,
      cited_ids: sourcing.planOutcomeId ? [sourcing.planOutcomeId] : [],
      asked: sourcing.clarify,
      model_id: sourcing.planModelId ?? "none",
      latency_ms: 0,
      reply_version: COPILOT_PROMPTS_VERSION,
      unverified_numbers: [],
      unit_mismatched_numbers: [],
      nothing_sent: true,
    };
    // X20.1d: shown-but-not-persisted is FORBIDDEN in either direction —
    // the transcript the desk sees and the transcript the model holds next
    // turn must never diverge. A question that cannot be remembered is not
    // asked at all: degrade to no-reply with the reason named.
    const persistedId = await persistClarifyingReply(db, input, reply.text, reply.cited_ids, warnings);
    if (persistedId == null) reply = null;
    else assistant_message_id = persistedId;
  } else if (!input.skip_reply) {
    // X21.7: the budget gates the COMPOSER too, not just sourcing — after
    // exhaustion, composing over a 100k window is the dearest answer on the
    // menu. The desk gets the memory state and the exhaustion line instead.
    if (budgetExhausted) {
      reply = null;
      warnings.push(
        `composition skipped — the ${TASK_TOKEN_BUDGET.toLocaleString()}-token task budget is spent ` +
        `(${spendBefore.toLocaleString()} before this turn). The memory state above is unaffected; ` +
        `the desk may extend the budget with the price shown. (The check runs at turn start — ` +
        `one in-flight turn can cross the line, by design and named.)`,
      );
    } else {
    // Verified against the window MINUS the assistant's own prior prose.
    //
    // A flagged figure was still shown and still persisted, so on the next turn
    // it sat in the verbatim tail — inside the context — and certified itself:
    //   turn N   "TCE would be 23,750/day"  -> flagged, fabricated
    //   turn N+1 "as I said, TCE is 23,750" -> verified
    // One invention became permanent truth on the second turn. The model's own
    // output is not evidence for the model's own claims; only the desk's words
    // and the deterministic artifacts are.
    // EVERY assistant turn in the window, not just the tail. A pinned or
    // kept-verbatim reply from an older build is rendered into the context too,
    // and subtracting only the tail left it able to certify its own figures.
    // Prefixed exactly as the window renders it, so the subtraction removes the
    // model's own line and cannot erase the identical words from a desk turn.
    //
    // THROUGH `renderedTurnText`, not a template literal that looks the same.
    // Hand-building it from RAW content is what broke this: the renderer had
    // started spacing JSON fragments, so for any reply containing a `{…}` or
    // `[…]` — an engine result, a distance array, a shortlist — the two strings
    // differed, the literal subtraction matched nothing, and the hole this
    // whole block exists to close was open again. One copy of the string, in
    // the module that owns the window.
    const assistantTurns = verbatim.filter((t) => t.role === "assistant");
    const selfAuthored = assistantTurns.map((t) => renderedTurnText("assistant", t.content));

    // Retrieval can re-import the model's own prose, so a unit that IS an
    // assistant message is subtracted too — matched by ID, never by content.
    //
    // Content matching was wrong in both directions and could not be tuned out
    // of either. Too loose and it deleted real documents: a reply quoting one
    // line of a market report erased that line from the report, and every
    // correctly-sourced figure in it came back to the desk as fabricated. Too
    // strict and a short reply — exactly where a fabricated rate lives — was
    // re-imported and certified itself. A length floor cannot separate the two,
    // because the retrieval unit is caller-supplied, so the caller picks the
    // length. Identity can.
    //
    // The residual is stated rather than papered over: a retrieval path that
    // renders assistant prose under some OTHER id is not caught here. That is a
    // miss, not a false alarm, and it is the direction to fail in.
    // Id AND content. The id says which message this claims to be; the
    // containment check says it really is that message. Retrieval units are
    // caller-supplied, so an id alone would let a caller subtract ARBITRARY text
    // from the verifiable context by labelling it with an assistant message id —
    // erasing real sources and having their figures reported as fabricated.
    //
    // And it is NOT merely noise — that reasoning was wrong and is corrected
    // here, because a future edit trusting it would reopen the hole. Erasing a
    // figure from the corpus removes it from `present`, so a REPLY quoting a
    // NEIGHBOURING figure loses its evidence while a fabrication that happens to
    // match the erased text can pass: subtracting "14,500" from a report and
    // answering "4,500" verified. It removes flags as readily as it adds them.
    const byId = new Map(assistantTurns.map((t) => [t.id, t.content]));
    for (const unit of input.retrieved ?? []) {
      const content = byId.get(unit.id);
      if (content !== undefined && content.length > 0 && unit.text.includes(content)) {
        // Subtract the text AS THE WINDOW RENDERS IT. Retrieved units are
        // normalised on the way in, so pushing the raw text matched nothing and
        // the subtraction was silently dead — the exact "correct fix, wrong
        // string" failure this loop keeps turning up.
        selfAuthored.push(renderedRetrievedText(unit.text));
      }
    }

    const outcome = await generateReply(context.prompt, { selfAuthored });
    replyUsage = outcome.usage ?? null;
    warnings.push(...outcome.warnings);
    if (outcome.reply) {
      reply = outcome.reply;
      // Append-only: the assistant turn joins the transcript, so the next turn's
      // backlog compacts it like any other. Without this the thread would
      // remember only one side of its own conversation.
      // Nothing is silently dropped — including a citation the model invented.
      // The filter used to discard malformed ids in silence, and the route then
      // returned the UNFILTERED list, so the response and the stored row
      // disagreed about what the answer was based on.
      const citable = outcome.reply.cited_ids.filter(isUuid);
      const uncitable = outcome.reply.cited_ids.filter((id) => !isUuid(id));
      if (uncitable.length > 0) {
        // Not alarming: state items and retrieved units are rendered into the
        // window with their own id forms (`[c_a1b2…]`, `[kind id]`), so citing
        // one is correct behaviour — it simply is not a stage outcome, and
        // `outcome_ids` is a uuid[] that can only hold stage outcomes.
        warnings.push(
          `assistant cited ${uncitable.join(", ")}, which are not stage-outcome ids — kept in ` +
          `the reply, not added to the stored citation chain`,
        );
      }
      const foreign = citable.filter((id) => !outcomeIds.has(id));
      if (foreign.length > 0) {
        // `outcome_ids` is a uuid[], so no FK can hold this line: a well-formed
        // id for another tenant's artifact would store cleanly and read as
        // provenance. Only what was actually in the window can be cited.
        warnings.push(
          `assistant cited ${foreign.join(", ")}, which were not in its window — forged ` +
          `provenance, dropped`,
        );
      }
      reply.cited_ids = citable.filter((id) => outcomeIds.has(id));

      // X42.18(c): a memory-only turn is a VISIBLE banner in the thread, not
      // a swallowed warnings[] entry. The SAME text is returned and persisted
      // (X20.1d — shown and stored never diverge), and the degrade lands on
      // the ops incident ledger NOW; the >30%-daily paging stays with the
      // worker_runs rate detector (its own stream, never fought over a row).
      if (sourcing?.degraded) {
        reply.text = `⚠ sourcing failed: ${sourcing.degraded.reason} — this answer uses conversation memory only.\n\n${reply.text}`;
        await recordOpsIncident(db, {
          detector: "copilot_turn_degraded", subject: "copilot",
          severity: 2,
          title: "copilot turn answered memory-only",
          note: sourcing.degraded.reason.slice(0, 500),
          facts: { thread_id: input.thread_id, turn_id: chain?.turn_id ?? null },
        }).catch((e) => warnings.push(`ops incident write failed (${(e as Error).message})`));
      }

      try {
        const row = await appendMessage(db, {
          tenant_id: input.tenant_id,
          thread_id: input.thread_id,
          role: "assistant",
          content: outcome.reply.text,
          outcome_ids: reply.cited_ids,
        });
        assistant_message_id = row.id;
      } catch (e) {
        warnings.push(
          `assistant reply generated but not persisted (${(e as Error).message}) — it is ` +
          `shown to the desk and will NOT be in the thread on reload`,
        );
      }
    } else if (outcome.reason) {
      warnings.push(outcome.reason);
    }
    }
  }

  // X21.7: the turn's vendor-billed tokens land on the thread's ledger — a
  // `turn_usage` outcome, so the budget check at the NEXT turn reads real
  // spend. Planner + composer seats; capability-internal model calls are
  // outside this meter (named in lib/chat/budget.ts).
  // X42.18: a chained turn's ledger row ALSO ends the chain — the COMPOSE
  // hop's idempotency check reads the turn_id back, and /ops reads the
  // chain's hop count and wall time as first-class metrics.
  const turnUsage = {
    prompt_tokens: (sourcing?.plannerUsage?.prompt_tokens ?? 0) + (replyUsage?.prompt_tokens ?? 0),
    completion_tokens: (sourcing?.plannerUsage?.completion_tokens ?? 0) + (replyUsage?.completion_tokens ?? 0),
    total_tokens: (sourcing?.plannerUsage?.total_tokens ?? 0) + (replyUsage?.total_tokens ?? 0),
    cache_read_tokens: (sourcing?.plannerUsage?.cache_read_tokens ?? 0) + (replyUsage?.cache_read_tokens ?? 0),
  };
  if (turnUsage.total_tokens > 0 || chain) {
    try {
      await recordOutcome(db, {
        tenant_id: input.tenant_id,
        thread_id: input.thread_id,
        kind: "turn_usage",
        payload: {
          billed_tokens: turnUsage,
          thread_total_before: spendBefore,
          thread_total_after: spendBefore + turnUsage.total_tokens,
          budget: TASK_TOKEN_BUDGET,
          meter: "planner+composer (capability-internal model calls unmetered, named)",
          ...(chain ? { turn_id: chain.turn_id, chain: { hops: chain.hops, chain_ms: Math.max(0, Date.now() - Date.parse(chain.started_at)) } } : {}),
        },
      });
    } catch (e) {
      warnings.push(`turn_usage ledger write failed (${(e as Error).message}) — the budget ledger understates this turn`);
    }
  }

  return {
    message, state: finalState, context, conservation: prep.conservation,
    reply, assistant_message_id,
    sourcing_degraded: sourcing?.degraded != null,
    warnings,
  };
}

/**
 * X20.1d: persist the assistant's clarifying question, or NULL it — a reply
 * that cannot be remembered is not shown (the transcript the desk sees and
 * the transcript the model holds must never diverge in either direction).
 */
export async function persistClarifyingReply(
  db: SupabaseClient,
  input: { tenant_id: string; thread_id: string },
  replyText: string,
  citedIds: string[],
  warnings: string[],
): Promise<string | null> {
  try {
    const row = await appendMessage(db, {
      tenant_id: input.tenant_id,
      thread_id: input.thread_id,
      role: "assistant",
      content: replyText,
      outcome_ids: citedIds,
    });
    return row.id;
  } catch (e) {
    warnings.push(`clarifying reply NOT shown: persist failed (${(e as Error).message}) — an unpersisted question would diverge the transcripts (X20.1d); the plan asks again next turn`);
    return null;
  }
}

/**
 * X21.3(b): entity ids carried by capability results → linked_refs slots.
 * Reads the payload shapes the capabilities ACTUALLY return: `imo` and
 * `vessel_imo` on any object, fixtures under `fixtures[].id` and the
 * voyages row, negotiation/cargo ids by their key names. estimate_id and
 * cargo_order_id fill only when a payload genuinely carries them — the
 * slots stay honestly empty otherwise (never fabricated from lookalikes).
 */
export function detectLinkedRefs(results: { capability: string; result?: CapabilityResult | null }[]): Record<string, number | string | null> {
  const out: Record<string, number | string | null> = { vessel_imo: null, negotiation_id: null, cargo_order_id: null, fixture_id: null, estimate_id: null };
  const scan = (x: unknown): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x)) { for (const v of x) scan(v); return; }
    const o = x as Record<string, unknown>;
    if (out.vessel_imo == null) {
      const imo = typeof o.imo === "number" && o.imo > 0 ? o.imo
        : typeof o.vessel_imo === "number" && o.vessel_imo > 0 ? o.vessel_imo : null;
      if (imo != null) out.vessel_imo = imo;
    }
    for (const [slot, keys] of [
      ["negotiation_id", ["negotiation_id", "nego_id"]],
      ["cargo_order_id", ["cargo_order_id"]],
      ["fixture_id", ["fixture_id"]],
      ["estimate_id", ["estimate_id"]],
    ] as const) {
      if (out[slot] == null) {
        for (const k of keys) {
          const v = o[k];
          if (typeof v === "string" && v.length >= 8) { out[slot] = v; break; }
        }
      }
    }
    // fixtures[] rows carry the fixture's OWN id — plural parents included
    if (out.fixture_id == null && typeof o.id === "string" && o.id.length >= 8 && ("heard_at" in o || "fixed_on" in o || "rate_value" in o)) {
      out.fixture_id = o.id;
    }
    for (const v of Object.values(o)) scan(v);
  };
  for (const r of results) scan(r.result?.payload);
  return out;
}
