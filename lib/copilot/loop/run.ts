/**
 * X51 — THE WIRE: what actually runs a resolution loop.
 *
 * `engine.ts` is the mechanics, `seat.ts` is the model, `state.ts` is the
 * durability. This is the piece whose absence would leave all three as a
 * library nothing calls — the same defect X43 had, where "the whole layer
 * existed but never ran".
 *
 * One invocation of `runLoopHop`:
 *   1. loads the loop row and REBUILDS its state from the database;
 *   2. runs steps until the loop terminates, parks, or the platform hop
 *      ceiling nears;
 *   3. writes the outcome back — parked with its wake condition, done with
 *      its board, or re-fired as the next hop.
 *
 * Everything the loop commissions goes through `executeCapabilityCall` — the
 * same validated runner path a plan's calls take, the same registry zod
 * schemas, the same stage-outcome persistence, the same gates INSIDE the
 * instruments. Nothing the seat asks for bypasses a wall.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getCapability } from "@/lib/copilot/registry";
import { executeCapabilityCall, argRejectionNote, type ExecuteCallEnv } from "@/lib/copilot/runner";
import { fireWorker } from "@/lib/ops/dispatch";
import { appendMessage } from "@/lib/chat/store";
import { tenantScopedDb } from "@/lib/tenant-db";
import { runLoop, type LoopEnginePorts, type LoopRunResult, type LoopState, type PersistedStep } from "@/lib/copilot/loop/engine";
import { makeLoopPlanPort } from "@/lib/copilot/loop/seat";
import { appendStep, createLoop, loadLoop, LoopStepCollision, parkLoop, resumeState, saveProgress } from "@/lib/copilot/loop/state";
import { makeNarrator, closeFeed } from "@/lib/copilot/loop/narration";
import { suggestPattern } from "@/lib/copilot/loop/patterns";
import type { LoopCall, LoopOutcome, LoopRecord, Seat } from "@/lib/copilot/loop/types";

/** Vercel's ceiling for this route, minus what a step needs to land.
 *  X55.4: sized against the loop's synchronous LANE PHASE-DRIVE — the loop
 *  now awaits a tonnage-lane phase as one instrument execution
 *  (LANE_PHASE_SYNC_MS inside run_matching), so a hop must host a seat plan
 *  turn plus that await plus the persist. The route carries Fluid's 800 s;
 *  this is that budget minus the margin. */
export const LOOP_HOP_MS = 680_000;

/* ────────────────────────── dispatch (X51.5b) ────────────────────────── */

export interface StartLoopInput {
  db: SupabaseClient;
  tenant_id: string;
  cargo_order_id?: string | null;
  thread_id?: string | null;
  desk_id?: string | null;
  goal?: string | null;
  seat?: Seat;
  budgets?: { tokens?: number; vendor_calls?: number; wall_clock_ms?: number };
  now?: Date;
  /** test seam — skip the worker fire and return the created loop */
  dispatch?: boolean;
}

export interface StartLoopResult {
  loop_id: string;
  thread_id: string | null;
  pattern: string | null;
  dispatched: boolean;
  detail: string;
}

/**
 * Start a resolution loop for a cargo order.
 *
 * The thread is created when the caller has none: X51.4 makes the desk thread
 * the run's visible surface, and a run nobody can watch is the thing the
 * hours-long silence problem was made of. The thread is the surface; the
 * transcript is `loop_steps` either way.
 */
export async function startResolutionLoop(input: StartLoopInput): Promise<StartLoopResult> {
  const db = input.db;
  const now = input.now ?? new Date();
  let threadId = input.thread_id ?? null;
  let order: Record<string, unknown> | null = null;

  if (input.cargo_order_id) {
    const { data } = await db
      .from("cargo_orders")
      .select("id, load_port, disch_port, laycan_from, laycan_to, stem_qty")
      .eq("id", input.cargo_order_id).eq("tenant_id", input.tenant_id).maybeSingle();
    order = (data as Record<string, unknown> | null) ?? null;
  }

  const goal =
    input.goal?.trim() ||
    (order
      ? `resolve tonnage for ${String(order.stem_qty ?? "")} mt ${String(order.load_port ?? "?")}→${String(order.disch_port ?? "?")}, laycan ${String(order.laycan_from ?? "?")}–${String(order.laycan_to ?? "?")}: every vessel that can really do the job, with her economics and the contact lane the desk owns`
      : "resolve the desk's tonnage question end to end");

  let declaredOpens = false;
  {
    // only ever a tie-breaker for the OPENING geometry when the laycan does
    // not parse — a failed read must not stop a registration from resolving
    const { count } = await db
      .from("declared_opens")
      .select("*", { count: "exact", head: true })
      .eq("tenant_id", input.tenant_id);
    declaredOpens = (count ?? 0) > 0;
  }
  const shape = suggestPattern({
    laycan_from: (order?.laycan_from as string | null) ?? null,
    laycan_to: (order?.laycan_to as string | null) ?? null,
    now,
    has_declared_opens: declaredOpens,
  });

  if (!threadId) {
    const { data, error } = await db
      .from("chat_threads")
      .insert({
        tenant_id: input.tenant_id,
        desk_id: input.desk_id ?? null,
        title: order ? `resolve ${String(order.load_port ?? "")}→${String(order.disch_port ?? "")}` : "resolution",
        kind: "matching",
        linked_refs: input.cargo_order_id ? { cargo_order_id: input.cargo_order_id } : {},
      })
      .select("id")
      .single();
    if (error) throw new Error(`startResolutionLoop: thread create failed: ${error.message}`);
    threadId = String(data.id);
  }

  const loop = await createLoop(db, {
    tenant_id: input.tenant_id,
    thread_id: threadId,
    cargo_order_id: input.cargo_order_id ?? null,
    seat: input.seat ?? (input.cargo_order_id ? "charterer" : "shipowner"),
    goal,
    pattern: shape.suggested,
    ...(input.budgets ? { budgets: input.budgets } : {}),
    now,
  });

  // step 0 is the loop's own opening line — the desk sees the run start
  await appendStep(db, loop, {
    step_n: 0,
    kind: "plan",
    action: "start",
    narration: `starting resolution — ${shape.basis}; opening geometry: ${shape.suggested}`,
    payload: { goal, pattern: shape.suggested, basis: shape.basis, days_to_laycan: shape.days_to_laycan },
  });
  await saveProgress(db, loop.id, { step_n: 0 });

  if (input.dispatch === false) {
    return { loop_id: loop.id, thread_id: threadId, pattern: shape.suggested, dispatched: false, detail: "created, not dispatched (caller asked)" };
  }
  const origin = process.env.APP_ORIGIN;
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!origin || !secret) {
    // X55.4: a created-but-never-dispatched loop is `running` with no hop —
    // the one state nothing used to pick up. Park it on a one-minute timer so
    // the wake sweep owns the retry (the chain-watch lesson, applied to the
    // loop's own dispatcher).
    await parkLoop(db, loop.id, { after_minutes: 1, why: "the initial dispatch was never attempted (APP_ORIGIN/INGEST_WEBHOOK_SECRET not configured) — the wake cron re-fires this run" }, now);
    return { loop_id: loop.id, thread_id: threadId, pattern: shape.suggested, dispatched: false, detail: "APP_ORIGIN/INGEST_WEBHOOK_SECRET not configured — the loop is parked on a one-minute timer and the wake cron re-fires it" };
  }
  const fired = await fireWorker(origin, secret, "/api/workers/loop-run", { loop_id: loop.id });
  if (!fired.dispatched) {
    // same shape as the hop-time failure path in runLoopHop: never leave a
    // running loop with nothing coming — park on a short timer, the wake
    // dispatcher owns the retry.
    await parkLoop(db, loop.id, { after_minutes: 1, why: `the initial dispatch failed (${fired.detail}) — the wake cron resumes this run` }, now);
  }
  return { loop_id: loop.id, thread_id: threadId, pattern: shape.suggested, dispatched: fired.dispatched, detail: fired.detail };
}

/* ─────────────────────────── the hop ─────────────────────────── */

export interface HopResult {
  loop_id: string;
  exit: LoopRunResult["exit"] | "collision" | "not_found" | "terminal";
  note: string;
  steps: number;
  next_fired: boolean;
}

export async function runLoopHop(
  db: SupabaseClient,
  loopId: string,
  opts?: {
    now?: () => Date;
    hopDeadlineAt?: number;
    /** test seam — a scripted planner instead of the model */
    planPort?: LoopEnginePorts["plan"];
    /** test seam — skip the self re-fire */
    fireNext?: (loopId: string) => Promise<{ dispatched: boolean; detail: string }>;
    /** X52.3 — the scoped-client constructor for capability execution.
     *  Default: tenantScopedDb. The route passes it explicitly so the
     *  construction lives at the edge. */
    capabilityDb?: (tenantId: string) => SupabaseClient;
  },
): Promise<HopResult> {
  const now = opts?.now ?? (() => new Date());
  const loop = await loadLoop(db, loopId);
  if (!loop) return { loop_id: loopId, exit: "not_found", note: "no such loop", steps: 0, next_fired: false };
  if (loop.status === "done" || loop.status === "failed") {
    return { loop_id: loopId, exit: "terminal", note: `loop already ${loop.status} — this hop stops`, steps: 0, next_fired: false };
  }
  if (loop.status === "parked") {
    // a hop that arrives at a parked loop is a stray dispatch: the wake
    // dispatcher owns un-parking, and running here would race it
    return { loop_id: loopId, exit: "terminal", note: "loop is parked — the wake dispatcher owns re-entry; this hop stops rather than racing it", steps: 0, next_fired: false };
  }

  const state = await resumeState(db, loop);
  /* X52.3: what the seat COMMISSIONS runs on a client RLS-scoped to the loop's
   * tenant — taken from the loop ROW loaded above (server-side truth), never
   * from a hop body. The loop's own ledger (resolution_loops / loop_steps) and
   * narration stay on the passed db: 0119 makes those writes service-only, and
   * they carry the loop row's tenant explicitly. */
  const env = await buildExecuteEnv(
    (opts?.capabilityDb ?? tenantScopedDb)(loop.tenant_id),
    loop, now(),
  );
  const narrator = makeNarrator(db, loop, { deadline_at: loop.deadline_at, now });

  let collided = false;
  const ports: LoopEnginePorts = {
    plan: opts?.planPort ?? makeLoopPlanPort(),
    execute: (calls, stepN) => executeLoopCalls(env, calls, stepN),
    persist: async (step: PersistedStep) => {
      try {
        await appendStep(db, loop, step);
      } catch (e) {
        if (e instanceof LoopStepCollision) { collided = true; }
        throw e;
      }
    },
    ...(narrator ? { narrate: narrator } : {}),
    compose: (s) => composeBoard(env, s),
    now,
    hopDeadlineAt: opts?.hopDeadlineAt ?? Date.now() + LOOP_HOP_MS,
  };

  let result: LoopRunResult;
  try {
    result = await runLoop(state, ports);
  } catch (e) {
    if (collided || e instanceof LoopStepCollision) {
      return { loop_id: loopId, exit: "collision", note: (e as Error).message, steps: 0, next_fired: false };
    }
    // an unexpected throw is a VISIBLE failure, never a silent stall
    const detail = (e as Error).message.slice(0, 400);
    await saveProgress(db, loopId, { status: "failed", exit: "failed", exit_note: detail });
    await closeFeed(db, loop, { status: "failed", narration: `the run failed: ${detail}` });
    return { loop_id: loopId, exit: "failed", note: detail, steps: 0, next_fired: false };
  }

  const steps = result.steps.length;
  await saveProgress(db, loopId, { step_n: result.state.step_n, spent: result.state.spent, pattern: result.state.pattern });

  switch (result.exit) {
    case "hop": {
      const fire = opts?.fireNext ?? defaultFireNext;
      const fired = await fire(loopId);
      if (!fired.dispatched) {
        // the chain-watch lesson: a lost dispatch must not be silent. Park on
        // a one-minute timer so the wake cron picks it up.
        await parkLoop(db, loopId, { after_minutes: 1, why: `hop dispatch failed (${fired.detail}) — the wake cron resumes this run` }, now());
        return { loop_id: loopId, exit: "hop", note: `dispatch failed (${fired.detail}) — parked for the wake cron`, steps, next_fired: false };
      }
      return { loop_id: loopId, exit: "hop", note: result.exitNote, steps, next_fired: true };
    }
    case "parked":
    case "budget_parked": {
      await parkLoop(db, loopId, result.wake ?? { after_minutes: 10, why: result.exitNote }, now());
      return { loop_id: loopId, exit: result.exit, note: result.exitNote, steps, next_fired: false };
    }
    case "composed":
    case "stopped":
    case "clarify": {
      // The board is the DELIVERABLE, so it lands in the thread as a message
      // — not only as a narration line on a marker the client stops polling.
      // A run whose answer exists solely in a progress surface is a run the
      // desk has to go looking for.
      if (loop.thread_id) {
        const composeStep = [...result.steps].reverse().find((s) => s.kind === "compose" && s.payload);
        const content =
          result.exit === "clarify" ? `**One question before I go further:** ${result.exitNote}`
          : composeStep?.payload ? renderBoardMessage(composeStep.payload, result)
          : `Resolution ${result.exit}: ${result.exitNote}`;
        await appendMessage(db, {
          tenant_id: loop.tenant_id, thread_id: loop.thread_id, role: "assistant",
          content,
          outcome_ids: composeStep?.payload && typeof composeStep.payload.outcome_id === "string" ? [composeStep.payload.outcome_id] : [],
        }).catch((e) => console.warn(`loop board message not persisted: ${(e as Error).message}`));
      }
      await saveProgress(db, loopId, { status: "done", exit: result.exit, exit_note: result.exitNote.slice(0, 1000) });
      await closeFeed(db, loop, {
        status: "done",
        narration:
          result.exit === "composed" ? `board delivered — ${result.exitNote}`
          : result.exit === "clarify" ? `waiting on the desk: ${result.exitNote}`
          : `stopped — ${result.exitNote}`,
      });
      return { loop_id: loopId, exit: result.exit, note: result.exitNote, steps, next_fired: false };
    }
    case "failed": {
      await saveProgress(db, loopId, { status: "failed", exit: "failed", exit_note: result.exitNote.slice(0, 1000) });
      // A FAILURE MUST LAND IN THE THREAD. The chain has always done this
      // (failVisibly appends an assistant message); the loop only wrote the
      // marker, and the client renders nothing for a failed marker — so three
      // real runs died with `assistant_msgs_after = 0` and the desk saw an
      // empty thread. A run that fails silently is worse than one that fails.
      if (loop.thread_id) {
        await appendMessage(db, {
          tenant_id: loop.tenant_id, thread_id: loop.thread_id, role: "assistant",
          content: failureMessage(result.exitNote, result.state.step_n),
          outcome_ids: [],
        }).catch((e) => console.warn(`loop failure message not persisted: ${(e as Error).message}`));
      }
      await closeFeed(db, loop, { status: "failed", narration: `the run failed: ${result.exitNote}` });
      return { loop_id: loopId, exit: "failed", note: result.exitNote, steps, next_fired: false };
    }
  }
}

/**
 * The failure, rendered for the desk — in the desk's terms, not the stack's.
 *
 * The raw note is an ops string ("backbone ladder exhausted — attempt 1
 * (moonshotai/kimi-k3): OpenRouter 402: {\"error\":{\"message\":\"Insufficient
 * credits…"). A broker reading that in their thread learns nothing they can
 * act on, so the classes we can recognise are named with their remedy and the
 * raw note rides underneath for whoever is on call.
 */
export function failureMessage(exitNote: string, stepN: number): string {
  const credits = /402|insufficient credits|add more using/i.test(exitNote);
  const timeout = /abort|timed out|timeout|deadline/i.test(exitNote);
  const headline = credits
    ? "**This resolution could not run: the model provider is out of credits.** Nothing was searched and nothing was bought — the run stopped at its first thinking step. Top up the OpenRouter balance and re-ask; the order and everything already gathered are untouched."
    : timeout
      ? "**This resolution timed out before it could think.** No geography was bought. Re-ask — a retry re-uses whatever was already gathered rather than re-buying it."
      : "**This resolution failed.** Everything gathered before the failure is persisted and citable, so a re-ask continues from there rather than starting over.";
  return [
    headline,
    "",
    `_Failed at step ${stepN}. Technical detail: ${exitNote.slice(0, 400)}_`,
  ].join("\n");
}

/**
 * The board, rendered for the desk. DETERMINISTIC — every number here was
 * produced by an instrument and is reprinted, never recomputed and never
 * narrated into existence. The counters ride at the bottom because a board
 * without them invites the reader to assume the missing hulls do not exist.
 */
export function renderBoardMessage(payload: Record<string, unknown>, result: LoopRunResult): string {
  const rows = Array.isArray(payload.candidate_set) ? (payload.candidate_set as Record<string, unknown>[]) : [];
  const counters = (payload.counters ?? {}) as Record<string, number>;
  const lines: string[] = [];
  lines.push(`**Board** — ${rows.length} hull(s), pattern \`${result.state.pattern ?? "unstated"}\`, ${result.state.step_n} steps.`);
  lines.push("");
  if (rows.length) {
    lines.push("| Vessel | DWT | Free / ETA | Req. freight | Contact lane |");
    lines.push("|---|---|---|---|---|");
    for (const r of rows.slice(0, 25)) {
      const lane = r.reachable
        ? `${String(r.lane_status ?? "owned")}${r.named_human ? ` · ${String(r.named_human)}` : ""}`
        : "**no lane — enrich proposed**";
      lines.push(
        `| ${String(r.name ?? `IMO ${r.imo ?? "?"}`)} | ${r.dwt ?? "—"} | ${String(r.free_at ?? r.eta_date ?? "—")} | ` +
        `${r.be_freight_usd_mt != null ? `$${r.be_freight_usd_mt}/mt` : "unpriced"} | ${lane} |`,
      );
    }
    if (rows.length > 25) lines.push("", `_(${rows.length - 25} more on the board — read the full set through \`compose_board\`.)_`);
  } else {
    lines.push("_No hull reached the board._ That is a finding, not an answer: read the run feed for which instrument came back empty and what it cost to ask.");
  }
  lines.push("");
  const c = [
    counters.on_board != null ? `${counters.on_board} on the board` : null,
    counters.priced != null ? `${counters.priced} priced` : null,
    counters.needs_enrichment ? `${counters.needs_enrichment} needing a contact` : null,
    counters.unresolved_inputs ? `${counters.unresolved_inputs} unresolved input(s)` : null,
  ].filter(Boolean).join(" · ");
  if (c) lines.push(`_${c}._`);
  lines.push(
    `_Spent: ${result.state.spent.vendor_calls} vendor call(s), ${result.state.spent.tokens.toLocaleString()} tokens._`,
  );
  return lines.join("\n");
}

async function defaultFireNext(loopId: string): Promise<{ dispatched: boolean; detail: string }> {
  const origin = process.env.APP_ORIGIN;
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!origin || !secret) return { dispatched: false, detail: "APP_ORIGIN/INGEST_WEBHOOK_SECRET not configured" };
  return fireWorker(origin, secret, "/api/workers/loop-run", { loop_id: loopId });
}

async function buildExecuteEnv(db: SupabaseClient, loop: LoopRecord, now: Date): Promise<ExecuteCallEnv> {
  let deskId: string | null = null;
  let threadIsPrivate = false;
  let linkedRefs: ExecuteCallEnv["linkedRefs"] = loop.cargo_order_id ? { cargo_order_id: loop.cargo_order_id } : null;
  if (loop.thread_id) {
    const { data } = await db
      .from("chat_threads")
      .select("desk_id, private, linked_refs")
      .eq("id", loop.thread_id).eq("tenant_id", loop.tenant_id).maybeSingle();
    if (data) {
      deskId = (data.desk_id as string | null) ?? null;
      threadIsPrivate = (data as { private?: boolean }).private === true;
      const refs = (data.linked_refs ?? {}) as Record<string, unknown>;
      linkedRefs = {
        ...(refs as ExecuteCallEnv["linkedRefs"]),
        ...(loop.cargo_order_id ? { cargo_order_id: loop.cargo_order_id } : {}),
      };
    }
  }
  return {
    db, tenantId: loop.tenant_id, threadId: loop.thread_id ?? loop.id,
    deskId, threadIsPrivate, linkedRefs, now, planModelId: null,
    turnId: `loop:${loop.id}`,
  };
}

/**
 * Execute the seat's calls through the SAME validated path a plan's calls
 * take. An unknown capability or bad args is a DROP with a note that teaches
 * — the seat sees it next turn and corrects, which is the whole point of
 * closing the loop.
 */
export async function executeLoopCalls(env: ExecuteCallEnv, calls: LoopCall[], stepN: number): Promise<LoopOutcome[]> {
  const out: LoopOutcome[] = [];
  for (const c of calls) {
    const cap = getCapability(c.capability);
    if (!cap) {
      out.push({
        step_n: stepN, capability: c.capability, args: c.args, payload: null, summary: "",
        error: `unknown capability "${c.capability}" — not in the registry; nothing was run`,
        outcome_id: `${c.capability}:dropped`,
      });
      continue;
    }
    const parsed = cap.input.safeParse(c.args);
    if (!parsed.success) {
      out.push({
        step_n: stepN, capability: c.capability, args: c.args, payload: null, summary: "",
        error: argRejectionNote(parsed.error), outcome_id: `${c.capability}:dropped`,
      });
      continue;
    }
    const executed = await executeCapabilityCall(env, { capability: c.capability, args: c.args, why: c.why });
    out.push({
      step_n: stepN,
      capability: executed.capability,
      args: executed.args,
      payload: (executed.result?.payload as Record<string, unknown> | undefined) ?? null,
      summary: executed.result?.summary ?? "",
      error: executed.status === "error" || executed.status === "dropped" ? (executed.note ?? "failed") : null,
      outcome_id: executed.outcomeId ?? `${executed.capability}:unpersisted`,
    });
  }
  return out;
}

/**
 * The final deliverable — assembled by the `compose_board` instrument, not by
 * a prompt. The board the desk sees is a fact table with honest counters; the
 * seat's narration is what makes it readable, never what makes it true.
 */
async function composeBoard(env: ExecuteCallEnv, state: LoopState): Promise<{ narration: string; payload: Record<string, unknown> }> {
  const orderId = env.linkedRefs?.cargo_order_id ?? null;
  const executed = await executeCapabilityCall(env, {
    capability: "compose_board",
    args: orderId ? { order_id: orderId } : {},
    why: "the loop reached a board it can stand behind",
  });
  if (executed.status === "error" || !executed.result) {
    throw new Error(executed.note ?? "compose_board produced nothing");
  }
  const counters = (executed.result.payload as { counters?: Record<string, number> }).counters ?? {};
  return {
    narration:
      `${executed.result.summary} · ${state.step_n} steps, ${state.spent.vendor_calls} vendor call(s), ` +
      `${state.spent.tokens.toLocaleString()} tokens${state.pattern ? `, pattern ${state.pattern}` : ""}`,
    payload: { ...executed.result.payload, outcome_id: executed.outcomeId ?? null, counters },
  };
}
