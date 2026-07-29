/**
 * Persistence for conversation memory.
 *
 * Every function takes an explicit tenant_id and filters on it. The worker
 * client is service-role, which BYPASSES RLS — so the isolation that the
 * policies express for user sessions has to be re-expressed here by hand. A
 * missing `.eq("tenant_id", …)` in this file is a cross-tenant leak, which is
 * the top-ranked failure in the SOW's risk table (D4). Treat additions here
 * accordingly.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  AssembledContext, ChatMessage, ChatRole, StageKind, StageOutcome,
  ThreadKind, ThreadState,
} from "./types";
import { emptyThreadState } from "./types";

/**
 * Prefer an RLS-SCOPED client (lib/read-auth.ts) over the service-role client.
 * The explicit tenant filters below are defence in depth; with a service-role
 * client they are the ONLY defence, and one missing `.eq("tenant_id", …)` is a
 * cross-tenant leak.
 */
type Db = SupabaseClient;

/** Keyset cursor. `created_at` alone loses messages sharing a timestamp. */
export interface TurnCursor {
  created_at: string;
  id: string;
}

export interface ThreadRow {
  id: string;
  tenant_id: string;
  desk_id: string | null;
  title: string | null;
  kind: ThreadKind;
  linked_refs: Record<string, unknown>;
  created_at: string;
  archived_at: string | null;
  /** X20.1: the pending-turn marker (0063) — {status: running|done|failed, started_at, finished_at?} */
  turn_marker?: { status?: string; started_at?: string; finished_at?: string } | null;
}

export async function createThread(
  db: Db,
  input: { tenant_id: string; desk_id?: string | null; title?: string | null; kind?: ThreadKind; linked_refs?: Record<string, unknown> },
): Promise<ThreadRow> {
  const { data, error } = await db
    .from("chat_threads")
    .insert({
      tenant_id: input.tenant_id,
      desk_id: input.desk_id ?? null,
      title: input.title ?? null,
      kind: input.kind ?? "adhoc",
      linked_refs: input.linked_refs ?? {},
    })
    .select("*")
    .single();
  if (error) throw new Error(`createThread failed: ${error.message}`);
  return data as ThreadRow;
}

export async function getThread(db: Db, tenantId: string, threadId: string): Promise<ThreadRow | null> {
  const { data, error } = await db
    .from("chat_threads")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("id", threadId)
    .maybeSingle();
  if (error) throw new Error(`getThread failed: ${error.message}`);
  return (data as ThreadRow) ?? null;
}

/**
 * Threads for the rail, newest activity first.
 *
 * Ordered by the thread's own `created_at` rather than by last message: a
 * last-activity sort needs a per-thread aggregate over a partitioned table, and
 * on a rail that reloads constantly that is the wrong cost. Archived threads are
 * excluded unless asked for.
 */
export async function listThreads(
  db: Db,
  tenantId: string,
  opts: { limit?: number; includeArchived?: boolean } = {},
): Promise<ThreadRow[]> {
  // 201, not 200: the caller over-fetches by one to detect truncation, and a
  // hard 200 cap would swallow that probe at exactly the page size the rail
  // asks for — reporting "no more threads" precisely when there are.
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50), 1), 201);
  let q = db
    .from("chat_threads")
    .select("*")
    .eq("tenant_id", tenantId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (!opts.includeArchived) q = q.is("archived_at", null);

  const { data, error } = await q;
  if (error) throw new Error(`listThreads failed: ${error.message}`);
  return (data ?? []) as ThreadRow[];
}

/**
 * One thread's transcript, oldest first — what the UI renders on reload.
 *
 * Paged on the same (created_at, id) keyset the compaction backlog uses, so a
 * message sharing a timestamp with another cannot be skipped by the pager the
 * way a naive `created_at >` cursor would skip it.
 */
/** The only two shapes a keyset cursor may have. Anything else is an attack. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?$/;

function assertCursor(c: TurnCursor): void {
  if (!UUID_RE.test(c.id)) throw new Error("cursor id must be a uuid");
  if (!TIMESTAMP_RE.test(c.created_at)) throw new Error("cursor created_at must be an ISO timestamp");
}

export async function loadHistory(
  db: Db,
  tenantId: string,
  threadId: string,
  opts: { limit?: number; after?: TurnCursor | null } = {},
): Promise<{ messages: ChatMessage[]; next: TurnCursor | null; truncated: boolean }> {
  // Floored: PostgREST passes a fractional limit to Postgres, which rejects it,
  // so `?limit=2.5` became a 500 with a raw database message.
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 100), 1), 500);
  let q = db
    .from("chat_messages")
    .select("id, thread_id, role, content, outcome_ids, created_at")
    .eq("tenant_id", tenantId)
    .eq("thread_id", threadId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(limit + 1);
  if (opts.after) {
    // The cursor is INTERPOLATED into a PostgREST filter expression, so it is
    // validated here rather than trusted. An `after_id` of
    //   `<uuid>),or(created_at.not.is.null`
    // closes the `and(` and appends an always-true disjunct — the wrapper
    // supplies the final paren, so the expression stays balanced and the cursor
    // is simply defeated, paging from row 1 forever. Tenant and thread are
    // separate AND'ed params so this could not cross either, but a pager that
    // silently restarts is an infinite scroll and a duplicated transcript.
    assertCursor(opts.after);
    q = q.or(
      `created_at.gt.${opts.after.created_at},` +
      `and(created_at.eq.${opts.after.created_at},id.gt.${opts.after.id})`,
    );
  }

  const { data, error } = await q;
  if (error) throw new Error(`loadHistory failed: ${error.message}`);

  // Over-fetch by one to detect more without a second round trip, and report
  // truncation rather than letting the caller assume it saw the whole thread.
  const rows = (data ?? []) as ChatMessage[];
  const truncated = rows.length > limit;
  const messages = truncated ? rows.slice(0, limit) : rows;
  const last = messages[messages.length - 1];
  return {
    messages,
    next: truncated && last ? { created_at: last.created_at, id: last.id } : null,
    truncated,
  };
}

export async function appendMessage(
  db: Db,
  input: { tenant_id: string; thread_id: string; role: ChatRole; content: string; outcome_ids?: string[] },
): Promise<ChatMessage> {
  const { data, error } = await db
    .from("chat_messages")
    .insert({
      tenant_id: input.tenant_id,
      thread_id: input.thread_id,
      role: input.role,
      content: input.content,
      outcome_ids: input.outcome_ids ?? [],
    })
    .select("id, thread_id, role, content, outcome_ids, created_at")
    .single();
  if (error) throw new Error(`appendMessage failed: ${error.message}`);
  return data as ChatMessage;
}

/**
 * The compaction BACKLOG: turns after the cursor, OLDEST FIRST.
 *
 * The ordering is load-bearing. This used to read newest-first with a limit,
 * which on a long uncompacted thread returned only the most recent N turns —
 * and the cursor then advanced past every older turn that had never been read.
 * Those turns' obligations were silently lost: not in state, not in the window,
 * and permanently behind the cursor. Oldest-first means the cursor can only
 * ever march forward over turns that were actually examined.
 *
 * `limit` bounds one batch, not the thread; a long backlog drains over
 * successive turns instead of being skipped.
 */
export async function loadBacklogSince(
  db: Db,
  tenantId: string,
  threadId: string,
  after: TurnCursor | null,
  limit = 60,
): Promise<ChatMessage[]> {
  let q = db
    .from("chat_messages")
    .select("id, thread_id, role, content, outcome_ids, created_at")
    .eq("tenant_id", tenantId)
    .eq("thread_id", threadId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(limit);

  // Keyset, not `created_at > cursor`. created_at defaults to now() =
  // transaction_timestamp(), so a user turn and its assistant reply written in
  // one transaction share it EXACTLY — and a strict `>` would skip one of them
  // forever. Compare on (created_at, id) so ties are broken, never dropped.
  if (after) {
    q = q.or(
      `created_at.gt.${after.created_at},` +
      `and(created_at.eq.${after.created_at},id.gt.${after.id})`,
    );
  }

  const { data, error } = await q;
  if (error) throw new Error(`loadBacklogSince failed: ${error.message}`);
  return (data ?? []) as ChatMessage[];
}

/** The newest turns, oldest-first — what stays verbatim in the window. */
export async function loadRecentTurns(
  db: Db,
  tenantId: string,
  threadId: string,
  limit: number,
): Promise<ChatMessage[]> {
  const { data, error } = await db
    .from("chat_messages")
    .select("id, thread_id, role, content, outcome_ids, created_at")
    .eq("tenant_id", tenantId)
    .eq("thread_id", threadId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`loadRecentTurns failed: ${error.message}`);
  return ((data ?? []) as ChatMessage[]).slice().reverse();
}

export async function loadState(db: Db, tenantId: string, threadId: string): Promise<ThreadState> {
  const { data, error } = await db
    .from("thread_state")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("thread_id", threadId)
    .maybeSingle();
  if (error) throw new Error(`loadState failed: ${error.message}`);
  if (!data) return emptyThreadState(threadId);
  return {
    thread_id: threadId,
    intent: data.intent ?? null,
    acting_for: data.acting_for ?? null,
    acting_for_provenance: data.acting_for_provenance ?? null,
    entities: data.entities ?? [],
    constraints: data.constraints ?? [],
    decisions: data.decisions ?? [],
    commitments: data.commitments ?? [],
    open_questions: data.open_questions ?? [],
    compacted_through_message_id: data.compacted_through_message_id ?? null,
    pinned_message_ids: data.pinned_message_ids ?? [],
    updated_at: data.updated_at ?? null,
  };
}

/** Load specific turns by id — how pinned (unfoldable) turns re-enter the window. */
export async function loadTurnsByIds(
  db: Db,
  tenantId: string,
  threadId: string,
  ids: string[],
): Promise<ChatMessage[]> {
  if (ids.length === 0) return [];
  const { data, error } = await db
    .from("chat_messages")
    .select("id, thread_id, role, content, outcome_ids, created_at")
    .eq("tenant_id", tenantId)
    .eq("thread_id", threadId)
    .in("id", ids)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) throw new Error(`loadTurnsByIds failed: ${error.message}`);
  return (data ?? []) as ChatMessage[];
}

/**
 * Upsert typed state.
 *
 * The append-only guarantee is enforced by the `thread_state_append_only`
 * trigger, not here — so a bug in compaction surfaces as a loud constraint
 * violation instead of a quietly shortened obligation list. Do not "fix" a
 * failure from this call by pruning the payload.
 */
export async function saveState(db: Db, tenantId: string, state: ThreadState): Promise<void> {
  const { error } = await db.from("thread_state").upsert(
    {
      thread_id: state.thread_id,
      tenant_id: tenantId,
      intent: state.intent,
      acting_for: state.acting_for,
      acting_for_provenance: state.acting_for_provenance,
      entities: state.entities,
      constraints: state.constraints,
      decisions: state.decisions,
      commitments: state.commitments,
      open_questions: state.open_questions,
      compacted_through_message_id: state.compacted_through_message_id,
      pinned_message_ids: state.pinned_message_ids,
    },
    { onConflict: "thread_id" },
  );
  if (error) throw new Error(`saveState failed: ${error.message}`);
}

/** Raised when state changed underneath a read-modify-write. */
export class StateConflictError extends Error {
  constructor(threadId: string) {
    super(`thread_state for ${threadId} changed since it was read — retry with fresh state`);
    this.name = "StateConflictError";
  }
}

/**
 * Save state ONLY if nobody else has written since it was read.
 *
 * saveState is a blind upsert, which is correct for runTurn (its writes are
 * append-only and idempotent, so a lost update simply re-derives next turn) but
 * wrong for user-initiated edits: two concurrent taps both read, both mutate
 * different items, and the second write silently discards the first. A desk
 * that retracts a wrong constraint and sees it come back has no reason to trust
 * the feature again.
 *
 * Guarded on `updated_at`, which the append-only trigger stamps on every write.
 */
export async function saveStateIfUnchanged(
  db: Db,
  tenantId: string,
  state: ThreadState,
  expectedUpdatedAt: string | null,
): Promise<void> {
  const payload = {
    intent: state.intent,
    acting_for: state.acting_for,
    acting_for_provenance: state.acting_for_provenance,
    entities: state.entities,
    constraints: state.constraints,
    decisions: state.decisions,
    commitments: state.commitments,
    open_questions: state.open_questions,
    compacted_through_message_id: state.compacted_through_message_id,
    pinned_message_ids: state.pinned_message_ids,
  };

  if (expectedUpdatedAt === null) {
    // No row existed when we read. A plain insert makes the race visible: if
    // someone created it meanwhile, this is a 23505 rather than a silent clobber.
    const { error } = await db
      .from("thread_state")
      .insert({ thread_id: state.thread_id, tenant_id: tenantId, ...payload });
    if (error) {
      if (error.code === "23505") throw new StateConflictError(state.thread_id);
      throw new Error(`saveStateIfUnchanged failed: ${error.message}`);
    }
    return;
  }

  const { data, error } = await db
    .from("thread_state")
    .update(payload)
    .eq("thread_id", state.thread_id)
    .eq("tenant_id", tenantId)
    .eq("updated_at", expectedUpdatedAt)
    .select("thread_id");
  if (error) throw new Error(`saveStateIfUnchanged failed: ${error.message}`);
  if (!data || data.length === 0) throw new StateConflictError(state.thread_id);
}

export async function recordOutcome(
  db: Db,
  input: { tenant_id: string; thread_id: string | null; kind: StageKind; payload: Record<string, unknown> },
): Promise<StageOutcome> {
  const { data, error } = await db
    .from("stage_outcomes")
    .insert({
      tenant_id: input.tenant_id,
      thread_id: input.thread_id,
      kind: input.kind,
      payload: input.payload,
    })
    .select("id, thread_id, kind, payload, created_at")
    .single();
  if (error) throw new Error(`recordOutcome failed: ${error.message}`);
  return data as StageOutcome;
}

export async function loadOutcomes(
  db: Db,
  tenantId: string,
  threadId: string,
  limit = 20,
): Promise<StageOutcome[]> {
  const { data, error } = await db
    .from("stage_outcomes")
    .select("id, thread_id, kind, payload, created_at")
    .eq("tenant_id", tenantId)
    .eq("thread_id", threadId)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`loadOutcomes failed: ${error.message}`);
  return (data ?? []) as StageOutcome[];
}

/**
 * Telemetry for the F14 evals: elision rate per thread, and the per-layer
 * budget picture behind any "the model forgot X" report.
 *
 * Failure here must not fail the turn — losing a metric is not losing an
 * answer — but it is returned so the caller can surface it rather than swallow.
 */
export async function recordAssembly(
  db: Db,
  input: { tenant_id: string; thread_id: string; message_id: string | null; context: AssembledContext },
): Promise<string | null> {
  const { context } = input;
  const { error } = await db.from("context_assemblies").insert({
    tenant_id: input.tenant_id,
    thread_id: input.thread_id,
    message_id: input.message_id,
    assembler_version: context.assembler_version,
    budget_tokens: context.budget_tokens,
    used_tokens: context.used_tokens,
    layers: context.layers.map((l) => ({
      name: l.name,
      priority: l.priority,
      cap_tokens: l.cap_tokens,
      used_tokens: l.used_tokens,
      admitted: l.admitted,
      elided: l.elided.length,
    })),
    elisions: context.elisions,
  });
  return error ? `assembly telemetry not recorded: ${error.message}` : null;
}
