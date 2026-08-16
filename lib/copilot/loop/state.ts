/**
 * X51.1 — the loop's DURABLE state.
 *
 * "Loop state (loop_id, step_n, action, args_hash, outcome_ref, tokens,
 * narration) persists per step — resumable after any death, replayable for
 * QA." That is this module: every read the engine needs to resume, every
 * write it makes as it goes, and the replay that reconstructs a whole run
 * from `loop_steps` alone.
 *
 * Nothing here judges anything. The engine owns the decisions; this owns the
 * fact that they survive.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { argsHash } from "@/lib/copilot/runner";
import { DEFAULT_LOOP_BUDGETS } from "@/lib/copilot/loop/budget";
import type { LoopState, PersistedStep } from "@/lib/copilot/loop/engine";
import type { LoopBudgets, LoopOutcome, LoopRecord, LoopSpent, Seat } from "@/lib/copilot/loop/types";

/** The loop's own deadline — long, because parked waits are inside it. */
export const LOOP_DEADLINE_MS = 12 * 3600_000;

export async function createLoop(
  db: SupabaseClient,
  input: {
    tenant_id: string;
    thread_id?: string | null;
    cargo_order_id?: string | null;
    seat: Seat;
    goal: string;
    pattern?: string | null;
    budgets?: Partial<LoopBudgets>;
    now?: Date;
  },
): Promise<LoopRecord> {
  const now = input.now ?? new Date();
  const budgets: LoopBudgets = { ...DEFAULT_LOOP_BUDGETS, ...(input.budgets ?? {}) };
  const spent: LoopSpent = { tokens: 0, vendor_calls: 0, started_at: now.toISOString() };
  const { data, error } = await db
    .from("resolution_loops")
    .insert({
      tenant_id: input.tenant_id,
      thread_id: input.thread_id ?? null,
      cargo_order_id: input.cargo_order_id ?? null,
      seat: input.seat,
      goal: input.goal,
      pattern: input.pattern ?? null,
      status: "running",
      step_n: 0,
      budgets,
      spent,
      deadline_at: new Date(now.getTime() + LOOP_DEADLINE_MS).toISOString(),
    })
    .select("*")
    .single();
  if (error) throw new Error(`createLoop: ${error.message}`);
  return rowToRecord(data as Record<string, unknown>);
}

export async function loadLoop(db: SupabaseClient, loopId: string): Promise<LoopRecord | null> {
  const { data, error } = await db.from("resolution_loops").select("*").eq("id", loopId).maybeSingle();
  if (error) throw new Error(`loadLoop: ${error.message}`);
  return data ? rowToRecord(data as Record<string, unknown>) : null;
}

export function rowToRecord(r: Record<string, unknown>): LoopRecord {
  return {
    id: String(r.id),
    tenant_id: String(r.tenant_id),
    thread_id: (r.thread_id as string | null) ?? null,
    cargo_order_id: (r.cargo_order_id as string | null) ?? null,
    seat: (r.seat as Seat) ?? "charterer",
    goal: String(r.goal ?? ""),
    pattern: (r.pattern as string | null) ?? null,
    status: (r.status as LoopRecord["status"]) ?? "running",
    step_n: Number(r.step_n ?? 0),
    budgets: { ...DEFAULT_LOOP_BUDGETS, ...((r.budgets as Partial<LoopBudgets> | null) ?? {}) },
    spent: {
      tokens: 0, vendor_calls: 0, started_at: String(r.created_at ?? new Date().toISOString()),
      ...((r.spent as Partial<LoopSpent> | null) ?? {}),
    },
    wake_at: (r.wake_at as string | null) ?? null,
    wake_event: (r.wake_event as string | null) ?? null,
    wake_ref: (r.wake_ref as string | null) ?? null,
    parked_reason: (r.parked_reason as string | null) ?? null,
    deadline_at: String(r.deadline_at ?? new Date(Date.now() + LOOP_DEADLINE_MS).toISOString()),
    exit: (r.exit as string | null) ?? null,
    exit_note: (r.exit_note as string | null) ?? null,
    created_at: String(r.created_at ?? ""),
  };
}

/**
 * Append one step. The unique (loop_id, step_n) constraint is the resume
 * guard: a double-fired hop collides here, and the collision is REPORTED
 * rather than swallowed — two hops racing the same loop is a dispatch bug,
 * and the second one must stop instead of duplicating spend.
 */
export class LoopStepCollision extends Error {}

/**
 * The step row's own payload ceiling. A read-class result rides the step so a
 * hop boundary cannot lose it (see `resumeState`), but a 19k-hull sweep must
 * not be duplicated into the transcript — the blackboard holds the big ones
 * and `board_read` fetches them back. Over the ceiling, the SHAPE survives and
 * says so, which is what the seat actually reasons over.
 */
export const STEP_PAYLOAD_MAX_CHARS = 32_000;

export function boundStepPayload(payload: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!payload) return {};
  let json: string;
  try {
    json = JSON.stringify(payload);
  } catch {
    return { truncated: true, note: "the step payload was not serialisable — the outcome row holds the truth" };
  }
  if (json.length <= STEP_PAYLOAD_MAX_CHARS) return payload;
  const result = (payload as { result?: Record<string, unknown> | null }).result ?? null;
  const keys = result && typeof result === "object" ? Object.keys(result) : [];
  const shape = Object.fromEntries(
    keys.map((k) => {
      const v = (result as Record<string, unknown>)[k];
      return [k, Array.isArray(v) ? `[${v.length} rows — read the stage outcome or re-read the board]` : v];
    }),
  );
  const shrunk = { summary: (payload as { summary?: string }).summary ?? "", result: shape, truncated: true };
  const shrunkJson = JSON.stringify(shrunk);
  return shrunkJson.length <= STEP_PAYLOAD_MAX_CHARS
    ? shrunk
    : {
        summary: (payload as { summary?: string }).summary ?? "",
        truncated: true,
        note: `payload ${json.length} chars — over the ${STEP_PAYLOAD_MAX_CHARS} step ceiling; re-read it through the instrument that produced it`,
      };
}

export async function appendStep(
  db: SupabaseClient,
  loop: { id: string; tenant_id: string },
  step: PersistedStep,
): Promise<void> {
  const { error } = await db.from("loop_steps").insert({
    loop_id: loop.id,
    tenant_id: loop.tenant_id,
    step_n: step.step_n,
    kind: step.kind,
    action: step.action ?? null,
    capability: step.capability ?? null,
    args: step.args ?? {},
    args_hash: step.args ? argsHash(step.args) : null,
    outcome_id: isUuid(step.outcome_id) ? step.outcome_id : null,
    narration: step.narration,
    payload: boundStepPayload(step.payload),
    tokens: step.tokens ?? 0,
    vendor_calls: step.vendor_calls ?? 0,
    error: step.error ?? null,
  });
  if (error) {
    if (/duplicate key|unique/i.test(error.message)) {
      throw new LoopStepCollision(
        `loop ${loop.id} step ${step.step_n} already exists — another hop is running this loop; this one stops rather than duplicating the spend`,
      );
    }
    throw new Error(`appendStep: ${error.message}`);
  }
}

/** Non-uuid outcome refs (a dropped call's synthetic id) must not poison the column. */
function isUuid(v: string | null | undefined): v is string {
  return typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

export async function saveProgress(
  db: SupabaseClient,
  loopId: string,
  patch: {
    step_n?: number;
    spent?: LoopSpent;
    pattern?: string | null;
    status?: LoopRecord["status"];
    wake_at?: string | null;
    wake_event?: string | null;
    wake_ref?: string | null;
    parked_reason?: string | null;
    /** set when the loop REGISTERS its own order mid-run (X51.6 act-first) */
    cargo_order_id?: string | null;
    exit?: string | null;
    exit_note?: string | null;
  },
): Promise<void> {
  const { error } = await db
    .from("resolution_loops")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", loopId);
  if (error) throw new Error(`saveProgress: ${error.message}`);
}

/**
 * X51.2 — park with a wake condition. EITHER a timer or an event; both are
 * recorded so the desk can see which one the run is waiting on.
 */
export async function parkLoop(
  db: SupabaseClient,
  loopId: string,
  wake: { after_minutes?: number; event?: string; ref?: string; why: string },
  now = new Date(),
): Promise<void> {
  await saveProgress(db, loopId, {
    status: "parked",
    wake_at: wake.after_minutes != null ? new Date(now.getTime() + wake.after_minutes * 60_000).toISOString() : null,
    wake_event: wake.event ?? null,
    wake_ref: wake.ref ?? null,
    parked_reason: wake.why.slice(0, 500),
  });
}

/** The steps, in order — the transcript a QA replay reads. */
export async function loadSteps(db: SupabaseClient, loopId: string, limit = 500): Promise<Record<string, unknown>[]> {
  const { data, error } = await db
    .from("loop_steps")
    .select("step_n, kind, action, capability, args, outcome_id, narration, payload, tokens, vendor_calls, error, created_at")
    .eq("loop_id", loopId)
    .order("step_n", { ascending: true })
    .limit(limit);
  if (error) throw new Error(`loadSteps: ${error.message}`);
  return (data ?? []) as Record<string, unknown>[];
}

/**
 * Rebuild the engine's state from the database — the ONLY way a hop starts.
 *
 * The instrument payloads are re-read from `stage_outcomes` rather than from
 * the step rows: the blackboard pattern (X43) keeps full payloads there, and
 * duplicating them into the transcript would put a 19k-hull sweep into two
 * tables and eventually into a context window.
 */
export async function resumeState(db: SupabaseClient, loop: LoopRecord): Promise<LoopState> {
  const steps = await loadSteps(db, loop.id);
  const narrations = steps.map((s) => String(s.narration ?? "")).filter(Boolean);
  const actSteps = steps.filter((s) => s.kind === "act" || (s.kind === "error" && s.capability));
  const outcomeIds = actSteps.map((s) => s.outcome_id).filter((id): id is string => typeof id === "string");

  // The step cursor comes from the TRANSCRIPT, never from the loop row.
  // `resolution_loops.step_n` is written when a hop ENDS; a hop that died
  // mid-way leaves the row behind the steps it already wrote, and resuming
  // from the row would re-number into a step that exists — the unique
  // constraint would then reject every retry and the run would be wedged
  // forever by its own resume guard.
  const maxStep = steps.reduce((m, s) => Math.max(m, Number(s.step_n ?? 0)), 0);
  // The same argument for SPEND: tokens and vendor calls are summed from the
  // steps that actually happened, so a death cannot make a run look cheaper
  // than it was and cannot spend a ceiling twice.
  const spentFromSteps = steps.reduce<{ tokens: number; vendor_calls: number }>(
    (a, s) => ({ tokens: a.tokens + Number(s.tokens ?? 0), vendor_calls: a.vendor_calls + Number(s.vendor_calls ?? 0) }),
    { tokens: 0, vendor_calls: 0 },
  );

  const payloads = new Map<string, { summary: string; payload: Record<string, unknown> | null }>();
  if (outcomeIds.length) {
    const { data } = await db.from("stage_outcomes").select("id, payload").in("id", outcomeIds);
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      const p = (row.payload ?? {}) as { result?: { summary?: string; payload?: Record<string, unknown> } };
      payloads.set(String(row.id), {
        summary: p.result?.summary ?? "",
        payload: p.result?.payload ?? null,
      });
    }
  }

  const outcomes: LoopOutcome[] = actSteps.map((s) => {
    const oid = typeof s.outcome_id === "string" ? s.outcome_id : null;
    const held = oid ? payloads.get(oid) : undefined;
    // READ-class capabilities have no stage_outcomes row of their own (they
    // roll into the context_pack), so without the step's own carried result a
    // hop boundary would silently drop every read payload the seat had — it
    // would wake up holding narration lines about a board it could no longer
    // see. The step row carries them for exactly this reason.
    const carried = (s.payload ?? {}) as { result?: Record<string, unknown> | null; summary?: string };
    return {
      step_n: Number(s.step_n ?? 0),
      capability: String(s.capability ?? "unknown"),
      args: (s.args ?? {}) as Record<string, unknown>,
      payload: held?.payload ?? carried.result ?? null,
      summary: held?.summary || carried.summary || String(s.narration ?? ""),
      error: (s.error as string | null) ?? null,
      outcome_id: oid ?? `${loop.id}:step${s.step_n}`,
    };
  });

  // X51.6: the ORDER block is re-read every hop, never carried. A loop that
  // registered its own order at step 3 must see that order at step 4 — the
  // whole act-first rule is worthless if the seat cannot tell that it worked.
  let order: Record<string, unknown> | null = null;
  if (loop.cargo_order_id) {
    const { data } = await db
      .from("cargo_orders")
      .select("id, stem_qty, tolerance, sf, laycan_from, laycan_to, load_port, disch_port, terms, reach_radius_nm, status")
      .eq("id", loop.cargo_order_id).eq("tenant_id", loop.tenant_id).maybeSingle();
    order = (data as Record<string, unknown> | null) ?? null;
  }
  if (!order) {
    // registered mid-run? the loop row may not carry the id yet — the
    // register_order outcome does, and it is the seat's own evidence
    const reg = [...outcomes].reverse().find((o) => o.capability === "register_order" && !o.error);
    const regId = (reg?.payload as { id?: string } | null)?.id;
    if (regId) {
      const { data } = await db
        .from("cargo_orders")
        .select("id, stem_qty, tolerance, sf, laycan_from, laycan_to, load_port, disch_port, terms, reach_radius_nm, status")
        .eq("id", regId).eq("tenant_id", loop.tenant_id).maybeSingle();
      order = (data as Record<string, unknown> | null) ?? null;
      if (order) await saveProgress(db, loop.id, { cargo_order_id: regId });
    }
  }

  return {
    loop_id: loop.id,
    seat: loop.seat,
    goal: loop.goal,
    pattern: loop.pattern,
    order,
    step_n: Math.max(maxStep, loop.step_n),
    budgets: loop.budgets,
    spent: {
      started_at: loop.spent.started_at,
      tokens: Math.max(spentFromSteps.tokens, loop.spent.tokens),
      vendor_calls: Math.max(spentFromSteps.vendor_calls, loop.spent.vendor_calls),
    },
    deadline_at: loop.deadline_at,
    outcomes,
    narrations,
    wokeFrom: loop.parked_reason,
  };
}
