/**
 * X42.18(a) — the chained turn. The 300 s platform ceiling stops being the
 * turn's ceiling: the turn is a self-chaining sequence of hops on the
 * detached worker route (the X42.14 coordinator pattern, proven on connect):
 *
 *   hop 1 (PLAN)     — prepareTurn (persist the ask, compact, seat), then the
 *                      planner with a GENEROUS 240 s budget and the dead-man's
 *                      ladder: kimi on attempts 1-2 (the retry IS the first
 *                      fallback — the next hop), qwen/qwen3.8-max only after
 *                      kimi failed the same call across 2 hops. The plan
 *                      outcome persists with the serving provider RECORDED
 *                      (the pin is retired — drift is alarmed from the
 *                      ledger, never depended on).
 *   hops 2..n (SOURCE) — execute the plan's capability calls; an engine-class
 *                      call gets a hop of its own with a fresh 240 s (the
 *                      full-pool run_cargo_matching / sieve_recheck class).
 *                      Every result persists before the hop ends, tagged
 *                      turn_id — a killed or double-fired hop diffs planned
 *                      calls against persisted outcomes and RESUMES.
 *   the re-plan hop  — X12.2 step 3, a hop of its own between source and
 *                      compose: a capability ERROR or a nothing-usable plan
 *                      earns ONE revision that routes around the failure.
 *   final (COMPOSE)  — the window is re-assembled read-only over the chain's
 *                      own persisted outcomes and the reply lands in the
 *                      thread as the assistant message.
 *
 * Each hop has its own fresh 300 s. The thread's turn_marker re-stamps per
 * hop ({hop, label}) so the client sees per-hop progress inside its existing
 * stale-marker window — "plan done · matching 2/3 · composing" instead of
 * silence. A total turn deadline (~15 min) bounds the chain; hitting it is a
 * VISIBLE failure in the thread, never a silent stall.
 *
 * X55.4: this chained turn is the NON-resolution path now — questions, reads,
 * drafting asks. A resolution ask (the entry verdict in the PLAN hop) goes to
 * the resolution loop and never reaches the planner below; the X44 lane chain
 * this turn used to kick off is retired.
 */

import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { prepareTurn, finalizeTurn, turnWindowSummary } from "./turn";
import { appendMessage, recordOutcome } from "./store";
import type { StageOutcome } from "./types";
import { planRetrieval, PlannerError, RetrievalPlan, type RetrievalPlanT } from "@/lib/copilot/planner";
import {
  isRetryAsk, latestUsablePlan, preparePlanCalls, executeCapabilityCall, writeContextPack,
  retrievedFromResults, priorOutcomesSummary, argsHash,
  type ExecutedCall, type PreparedCall, type SourcingLoopResult,
} from "@/lib/copilot/runner";
import { catalogText, getCapability } from "@/lib/copilot/registry";
import { COPILOT_PROMPTS_VERSION } from "@/lib/copilot/prompts";
import { fallbackRoute } from "@/lib/copilot/fallback-router";
import { loopEntryVerdict } from "@/lib/copilot/loop/entry";
import { recordOpsIncident } from "@/lib/ops/incidents";
import { tenantScopedDb } from "@/lib/tenant-db";
import type { ModelUsage } from "@/lib/openrouter";

/** The chain's total wall-clock budget (Artem: "minutes are fine; silence is not"). */
export const CHAIN_DEADLINE_MS = 15 * 60_000;
/** The planner's budget inside its own hop — generous, because the hop exists. */
export const CHAIN_PLANNER_TIMEOUT_MS = 240_000;
/** A heavy engine call in its OWN hop gets the same generosity. */
export const CHAIN_ENGINE_TIMEOUT_MS = 240_000;
/** Runaway bound — a chain longer than this is a bug, stopped visibly. */
export const CHAIN_MAX_HOPS = 24;
/** The dispatch doctrine: a timeout means the next hop runs untethered. */
const DISPATCH_CONFIRM_MS = 5_000;

const CarriedCall = z.object({
  capability: z.string(),
  args: z.record(z.string(), z.unknown()).default({}),
  why: z.string().nullable().default(null),
});
/** A trimmed ExecutedCall riding the hop body until the context_pack lands. */
const CarriedResult = z.object({
  capability: z.string(),
  args: z.record(z.string(), z.unknown()).default({}),
  status: z.enum(["ok", "error", "reused", "dropped"]),
  note: z.string().nullable().default(null),
  outcomeId: z.string().optional(),
  result: z.object({
    summary: z.string(),
    payload: z.record(z.string(), z.unknown()).default({}),
    gaps: z.array(z.string()).default([]),
    evidence_refs: z.array(z.string()).default([]),
  }).optional(),
});

export const ChainHopBody = z.object({
  tenant_id: z.string().uuid(),
  thread_id: z.string().uuid(),
  user_message: z.string().min(1),
  retrieved: z.array(z.object({ id: z.string(), kind: z.string(), text: z.string(), weight: z.number().optional() })).max(50).default([]),
  budget_tokens: z.number().int().min(256).optional(),
  skip_reply: z.boolean().default(false),
  hop: z.enum(["plan", "source", "replan", "compose"]).default("plan"),
  hop_index: z.number().int().min(0).default(0),
  turn_id: z.string().nullable().default(null),
  message_id: z.string().uuid().nullable().default(null),
  plan_attempts: z.number().int().min(0).default(0),
  replan_attempts: z.number().int().min(0).default(0),
  plan_outcome_id: z.string().uuid().nullable().default(null),
  plan: z.unknown().nullable().default(null),
  plan_model_id: z.string().nullable().default(null),
  schedule: z.array(CarriedCall).default([]),
  next_index: z.number().int().min(0).default(0),
  accum: z.array(CarriedResult).default([]),
  dropped: z.array(CarriedResult).default([]),
  replanned: z.boolean().default(false),
  planner_usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number(), total_tokens: z.number(), cache_read_tokens: z.number() }).nullable().default(null),
  sourcing_off: z.boolean().default(false),
  replan_warning: z.string().nullable().default(null),
  chain_started_at: z.string().nullable().default(null),
  deadline_at: z.string().nullable().default(null),
});
export type ChainHopBodyT = z.infer<typeof ChainHopBody>;

export interface ChainHopResult {
  hop: string;
  label: string;
  /** the next hop was dispatched (or attempted) */
  next: boolean;
  /** terminal hop: the turn is done (ok) or visibly failed (ok:false) */
  terminal: { ok: boolean; degraded: boolean; detail: string } | null;
  warnings: string[];
}

export interface ChainEnv { origin: string; secret: string }

/* ── marker + dispatch ── */

async function setMarker(db: SupabaseClient, body: ChainHopBodyT, m: Record<string, unknown>): Promise<void> {
  const { error } = await db.from("chat_threads").update({ turn_marker: m }).eq("id", body.thread_id).eq("tenant_id", body.tenant_id);
  if (error) console.warn(`turn_marker write failed: ${error.message}`);
}

/** The X42.14 dispatch doctrine, verbatim: an answer inside 5 s speaks for
 *  itself; a timeout means the next hop runs untethered; anything else is a
 *  genuine dispatch failure. */
async function fireNextHop(env: ChainEnv, next: ChainHopBodyT): Promise<{ dispatched: boolean; detail: string }> {
  try {
    const res = await fetch(`${env.origin}/api/workers/chat-turn`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-secret": env.secret },
      body: JSON.stringify(next),
      signal: AbortSignal.timeout(DISPATCH_CONFIRM_MS),
    });
    return { dispatched: true, detail: `http ${res.status}` };
  } catch (e) {
    const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
    if (timeout) return { dispatched: true, detail: "dispatch confirmed by timeout — the next hop runs untethered" };
    return { dispatched: false, detail: (e as Error).message.slice(0, 200) };
  }
}

/* ── outcome reads for resume + reconstruction ── */

async function loadTurnOutcomes(db: SupabaseClient, tenantId: string, threadId: string, turnId: string): Promise<StageOutcome[]> {
  const { data, error } = await db
    .from("stage_outcomes")
    .select("id, tenant_id, thread_id, kind, payload, created_at")
    .eq("tenant_id", tenantId)
    .eq("thread_id", threadId)
    .eq("payload->>turn_id", turnId)
    .order("created_at", { ascending: true })
    .limit(100);
  if (error) throw new Error(`turn outcomes read: ${error.message}`);
  return (data ?? []) as StageOutcome[];
}

function planUsageOf(payload: Record<string, unknown>): ModelUsage | null {
  const u = payload.usage as ModelUsage | undefined;
  return u && typeof u.total_tokens === "number" ? u : null;
}

function addUsage(a: ModelUsage | null, b: ModelUsage | null): ModelUsage | null {
  if (!a) return b;
  if (!b) return a;
  return {
    prompt_tokens: a.prompt_tokens + b.prompt_tokens,
    completion_tokens: a.completion_tokens + b.completion_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
    cache_read_tokens: a.cache_read_tokens + b.cache_read_tokens,
  };
}

/* ── the visible failure (the deadline, the hop ceiling, a broken dispatch) ── */

async function failVisibly(
  db: SupabaseClient,
  body: ChainHopBodyT,
  reason: string,
  warnings: string[],
): Promise<ChainHopResult> {
  // never overwrite a completed turn's thread — a late failure of a
  // double-fired chain must not append a failure below a real reply
  const outcomes = body.turn_id ? await loadTurnOutcomes(db, body.tenant_id, body.thread_id, body.turn_id).catch(() => []) : [];
  const composed = outcomes.some((o) => o.kind === "turn_usage");
  if (!composed) {
    await appendMessage(db, {
      tenant_id: body.tenant_id, thread_id: body.thread_id, role: "assistant",
      content: reason, outcome_ids: [],
    }).catch((e) => warnings.push(`failure message not persisted (${(e as Error).message})`));
  }
  await setMarker(db, body, { status: "failed", finished_at: new Date().toISOString(), note: reason.slice(0, 300) });
  await recordOpsIncident(db, {
    detector: "copilot_chain", subject: "copilot",
    severity: 2,
    title: "chat turn chain failed visibly",
    note: reason.slice(0, 500),
    facts: { thread_id: body.thread_id, turn_id: body.turn_id, hop: body.hop, hop_index: body.hop_index },
  }).catch((e) => warnings.push(`ops incident write failed (${(e as Error).message})`));
  warnings.push(reason);
  return { hop: body.hop, label: "failed", next: false, terminal: { ok: false, degraded: true, detail: reason }, warnings };
}

/* ── the hop machine ── */

export interface ChainDeps {
  /** X52.3 test seam — the scoped-client constructor. Default: tenantScopedDb. */
  scopedDb?: (tenantId: string) => SupabaseClient;
}

export async function runChainHop(db: SupabaseClient, env: ChainEnv, raw: unknown, deps?: ChainDeps): Promise<ChainHopResult> {
  const body = ChainHopBody.parse(raw);
  const warnings: string[] = [];
  const hopIndex = body.hop_index + 1;
  const now = new Date();
  const chainStartedAt = body.chain_started_at ?? now.toISOString();
  const deadlineAt = body.deadline_at ?? new Date(now.getTime() + CHAIN_DEADLINE_MS).toISOString();

  if (hopIndex > CHAIN_MAX_HOPS) {
    return failVisibly(db, body, `the turn's chain exceeded ${CHAIN_MAX_HOPS} hops — stopped visibly rather than run away; the work so far is persisted. Re-ask to retry.`, warnings);
  }
  if (Date.now() > Date.parse(deadlineAt)) {
    return failVisibly(db, body, `this turn exceeded its ${Math.round(CHAIN_DEADLINE_MS / 60_000)}-minute deadline at the ${body.hop} hop — the work so far is persisted (plans and results are on the thread's outcome ledger). Re-ask to retry.`, warnings);
  }

  /** dispatch the next hop; a genuine dispatch failure is a visible break */
  const go = async (next: Partial<ChainHopBodyT>, label: string): Promise<ChainHopResult> => {
    const nextBody: ChainHopBodyT = {
      ...body,
      ...next,
      hop_index: hopIndex,
      chain_started_at: chainStartedAt,
      deadline_at: deadlineAt,
    } as ChainHopBodyT;
    const fired = await fireNextHop(env, nextBody);
    if (!fired.dispatched) {
      return failVisibly(db, body, `the turn chain broke between hops (dispatch failed: ${fired.detail}) — the work so far is persisted; re-ask to continue.`, warnings);
    }
    return { hop: body.hop, label, next: true, terminal: null, warnings };
  };

  switch (body.hop) {
    /* ══════════ PLAN ══════════ */
    case "plan": {
      const first = body.message_id == null;
      const prep = await prepareTurn(db, {
        tenant_id: body.tenant_id, thread_id: body.thread_id, user_message: body.user_message,
        retrieved: body.retrieved, budget_tokens: body.budget_tokens, skip_reply: body.skip_reply,
      }, first ? undefined : { existingMessageId: body.message_id!, skipSeatInference: true });
      warnings.push(...prep.warnings.splice(0)); // hop-local warnings ride the result; the compose hop re-derives its own
      const turnId = body.turn_id ?? `${body.thread_id}:${prep.message.id}`;
      const carried = { ...body, turn_id: turnId, message_id: prep.message.id };
      await setMarker(db, body, { status: "running", started_at: now.toISOString(), hop: "plan", hop_index: hopIndex, label: body.plan_attempts > 0 ? `planning (attempt ${body.plan_attempts + 1})` : "planning", turn_id: turnId, deadline_at: deadlineAt });

      if (prep.sourcingOff) {
        return go({ ...carried, hop: "compose", sourcing_off: true }, "prep done — sourcing off, composing from memory");
      }

      // ══ X51.5(b)/X55.4: RESOLUTION GOES THROUGH THE LOOP — ONLY the loop ══
      // A tonnage resolution against a linked cargo order is the loop's job —
      // the one resolve path (X47.E0). The ask is already persisted by
      // prepareTurn, so handing off here costs nothing and skips paying a
      // planner whose plan the loop would immediately re-derive.
      //
      // X55.4 retired the chain as a RESOLUTION path: a resolution ask never
      // continues to the planner below, even when the loop cannot start. The
      // old fallback answered from a path that can no longer produce a board
      // (the lane's phase relay is gone), so "the desk got an answer" would
      // have been the dishonest outcome. Instead: a loop that was created but
      // not dispatched is parked on a one-minute timer (startResolutionLoop
      // does this itself) and the wake sweep re-fires it; a loop that could
      // not even be created fails the turn VISIBLY, so the ask is re-askable
      // rather than silently served by the retired path.
      const entry = loopEntryVerdict({
        message: body.user_message,
        linkedRefs: (prep.thread.linked_refs ?? null) as { cargo_order_id?: string | null } | null,
      });
      if (entry.loop) {
        try {
          const { startResolutionLoop } = await import("@/lib/copilot/loop/run");
          const started = await startResolutionLoop({
            db,
            tenant_id: body.tenant_id,
            thread_id: body.thread_id,
            cargo_order_id: ((prep.thread.linked_refs ?? {}) as { cargo_order_id?: string | null }).cargo_order_id ?? null,
            desk_id: prep.thread.desk_id ?? null,
            goal: body.user_message.trim().slice(0, 400),
          });
          if (started.dispatched) {
            // the loop owns the marker from here — it narrates one line per
            // step (X51.4), which is a better surface than "planning…"
            return {
              hop: body.hop, label: `resolution loop ${started.loop_id.slice(0, 8)} dispatched (${started.pattern ?? "geometry pending"})`,
              next: false,
              terminal: { ok: true, degraded: false, detail: entry.reason },
              warnings,
            };
          }
          // X55.4: queued, not answered. The loop row exists and is parked on
          // the wake dispatcher's short timer — the turn ends here honestly
          // rather than resolving on the retired chain.
          await setMarker(db, body, { status: "running", started_at: now.toISOString(), hop: "plan", hop_index: hopIndex, label: "resolution loop queued — the wake dispatcher re-fires it within a minute", turn_id: turnId, deadline_at: deadlineAt });
          warnings.push(`the resolution loop was created but not dispatched (${started.detail}) — it is parked on the wake cron's one-minute timer; X55.4: the chain no longer resolves, so this turn ends here instead of falling back`);
          return {
            hop: body.hop, label: `resolution loop ${started.loop_id.slice(0, 8)} queued for the wake dispatcher`,
            next: false,
            terminal: { ok: true, degraded: true, detail: `resolution loop queued, not dispatched: ${started.detail}` },
            warnings,
          };
        } catch (e) {
          return failVisibly(db, body, `the resolution loop could not start (${(e as Error).message.slice(0, 160)}) — the chain is retired as a resolution path (X55.4), so this fails visibly rather than answering from it. Re-ask to retry.`, warnings);
        }
      }

      // X20.2 first: a retry ask NEVER pays the planner — the thread's
      // persisted plan IS the plan (zero timeout exposure)
      if (first && isRetryAsk(body.user_message)) {
        const reuse = latestUsablePlan(prep.outcomes);
        if (reuse) {
          const planOutcome = await recordOutcome(db, {
            tenant_id: body.tenant_id, thread_id: body.thread_id, kind: "retrieval_plan",
            payload: {
              ...reuse.plan, model: reuse.modelId, reused_from: reuse.reusedFrom,
              prompts_version: COPILOT_PROMPTS_VERSION, turn_id: turnId,
            },
          });
          const { prepared, dropped } = preparePlanCalls(reuse.plan);
          return go({
            ...carried, hop: "source", plan_outcome_id: planOutcome.id, plan: reuse.plan,
            plan_model_id: reuse.modelId, schedule: prepared, dropped: dropped as never, next_index: 0,
          }, "plan reused (X20.2) — sourcing");
        }
      }

      // the planner, with the dead-man's ladder across hops
      const attempt = body.plan_attempts + 1;
      try {
        const planned = await planRetrieval({
          message: body.user_message,
          windowSummary: turnWindowSummary(prep),
          catalogText: catalogText(),
          priorOutcomesSummary: priorOutcomesSummary(prep.outcomes),
          tenantId: body.tenant_id,
          attempt,
          timeoutMs: CHAIN_PLANNER_TIMEOUT_MS,
        });
        const plan = planned.plan; // the planner softened the clarify-XOR already
        const planOutcome = await recordOutcome(db, {
          tenant_id: body.tenant_id, thread_id: body.thread_id, kind: "retrieval_plan",
          payload: {
            ask_type: plan.ask_type, calls: plan.calls, inferences: plan.inferences,
            not_fetching: plan.not_fetching, clarify: plan.clarify, stretch: plan.stretch,
            model: planned.modelId, provider: planned.provider, usage: planned.usage,
            attempt, prompts_version: COPILOT_PROMPTS_VERSION, turn_id: turnId,
          },
        });
        if (plan.clarify) {
          return go({ ...carried, hop: "compose", plan_outcome_id: planOutcome.id, planner_usage: addUsage(body.planner_usage, planned.usage) }, "plan asked one question — composing it");
        }
        const { prepared, dropped } = preparePlanCalls(plan);
        return go({
          ...carried, hop: "source", plan_outcome_id: planOutcome.id, plan,
          plan_model_id: planned.modelId, schedule: prepared, dropped: dropped as never,
          next_index: 0, planner_usage: addUsage(body.planner_usage, planned.usage),
        }, `plan done (${prepared.length} call${prepared.length === 1 ? "" : "s"}) — sourcing`);
      } catch (e) {
        const reason = e instanceof PlannerError ? e.message : `planner call failed: ${(e as Error).message}`;
        const usage = (e as PlannerError).usage ?? null;
        await recordOutcome(db, {
          tenant_id: body.tenant_id, thread_id: body.thread_id, kind: "retrieval_plan",
          payload: { degraded: reason, attempt, usage, prompts_version: COPILOT_PROMPTS_VERSION, turn_id: turnId },
        });
        if (attempt < 3) {
          // the ladder's middle rung: RETRY kimi on the next hop — a fresh
          // 300 s ceiling and a fresh provider roll, not a cached failure
          return go({ ...carried, hop: "plan", plan_attempts: attempt, planner_usage: addUsage(body.planner_usage, usage) }, `planner attempt ${attempt} failed — retrying on a fresh hop`);
        }
        // the ladder is exhausted — X42.18(b): the deterministic router is
        // the floor before memory-only
        const route = fallbackRoute(body.user_message);
        if (route) {
          const plan: RetrievalPlanT = {
            ask_type: route.ask_type, calls: route.calls.map((c) => ({ ...c, why: c.why })),
            inferences: [], not_fetching: ["everything else — the planner never planned; the router fired the one obvious capability"],
            clarify: null, stretch: `planner ladder exhausted (${reason}) — deterministic router floor: ${route.rule}`,
          };
          const planOutcome = await recordOutcome(db, {
            tenant_id: body.tenant_id, thread_id: body.thread_id, kind: "retrieval_plan",
            payload: {
              ...plan, model: null, router: route.rule, planner_failure: reason,
              prompts_version: COPILOT_PROMPTS_VERSION, turn_id: turnId,
            },
          });
          const { prepared, dropped } = preparePlanCalls(plan);
          return go({
            ...carried, hop: "source", plan_outcome_id: planOutcome.id, plan,
            plan_model_id: null, schedule: prepared, dropped: dropped as never,
            next_index: 0, planner_usage: addUsage(body.planner_usage, usage),
          }, `planner down — router floor fired (${route.rule})`);
        }
        return go({ ...carried, hop: "compose", planner_usage: addUsage(body.planner_usage, usage) }, "planner down, no router match — composing memory-only");
      }
    }

    /* ══════════ SOURCE ══════════ */
    case "source": {
      const turnId = body.turn_id!;
      const plan = RetrievalPlan.parse(body.plan);
      const schedule = body.schedule as PreparedCall[];
      const from = body.next_index;
      // the slice: an engine-class call gets a hop of its own (fresh 240 s);
      // everything lighter shares one hop in parallel
      const firstCall = schedule[from];
      if (!firstCall) {
        // nothing left (an empty schedule lands here directly) — pack, then
        // replan-or-compose
        return finishSourcing(db, body, plan, warnings, go);
      }
      const firstIsEngine = getCapability(firstCall.capability)?.class === "engine";
      const slice: PreparedCall[] = firstIsEngine ? [firstCall] : [];
      if (!firstIsEngine) {
        for (let i = from; i < schedule.length; i++) {
          if (getCapability(schedule[i].capability)?.class === "engine") break;
          slice.push(schedule[i]);
        }
      }
      const label = firstIsEngine
        ? `sourcing: ${firstCall.capability} (engine, hop of its own)`
        : `sourcing: ${slice.map((c) => c.capability).join(", ")}`;
      await setMarker(db, body, { status: "running", started_at: now.toISOString(), hop: "source", hop_index: hopIndex, label, turn_id: turnId, deadline_at: deadlineAt });

      const prep = await prepareTurn(db, {
        tenant_id: body.tenant_id, thread_id: body.thread_id, user_message: body.user_message,
        retrieved: body.retrieved, budget_tokens: body.budget_tokens, skip_reply: body.skip_reply,
      }, { existingMessageId: body.message_id!, skipSeatInference: true });
      warnings.push(...prep.warnings.splice(0));

      /* X52.3: capability execution runs on a client RLS-scoped to the turn's
       * tenant. The registry's reads — and the security_invoker views behind
       * them (`open_tonnage_current` among them) — assume exactly this client
       * ("Reads in this registry stay on the RLS-scoped client"); the service
       * role bypasses RLS, which was the cross-tenant read hole. The CONTROL
       * plane (markers, the outcome ledger, the context pack) keeps the passed
       * db: those writes carry explicit tenant filters, and the loop tables
       * are service-only by design (0119). `body.tenant_id` is not trusted
       * blind — the prepareTurn above binds it to the thread's row, and a
       * mismatch has already thrown. Built lazily so a fully-resumed slice
       * never pays the construction. */
      let scopedDb: SupabaseClient | null = null;
      const capabilityDb = () => (scopedDb ??= (deps?.scopedDb ?? tenantScopedDb)(body.tenant_id));
      const callEnv = {
        tenantId: body.tenant_id, threadId: body.thread_id, deskId: prep.thread.desk_id ?? null,
        threadIsPrivate: (prep.thread as { private?: boolean }).private ?? false,
        linkedRefs: (prep.thread.linked_refs ?? null) as never,
        now, planModelId: body.plan_model_id, turnId,
        capabilityTimeoutMs: firstIsEngine ? CHAIN_ENGINE_TIMEOUT_MS : undefined,
      };
      const sliceResults: ExecutedCall[] = [];
      for (const call of slice) {
        // RESUME, never restart: an outcome for (turn_id, capability,
        // args_hash) means a killed or double-fired hop already did this call
        const hash = argsHash(call.args);
        const { data: prior } = await db.from("stage_outcomes")
          .select("id, payload")
          .eq("tenant_id", body.tenant_id).eq("thread_id", body.thread_id)
          .eq("payload->>turn_id", turnId)
          .eq("payload->>capability", call.capability)
          .eq("payload->>args_hash", hash)
          .limit(1).maybeSingle();
        if (prior) {
          sliceResults.push({
            capability: call.capability, args: call.args, status: "reused",
            note: `already executed by an earlier hop — resumed, not re-run`,
            outcomeId: prior.id as string,
            result: (prior.payload as { result?: ExecutedCall["result"] }).result ?? undefined,
          });
          continue;
        }
        sliceResults.push(await executeCapabilityCall({ db: capabilityDb(), ...callEnv }, call));
      }
      const accum = [...body.accum, ...sliceResults] as never[];
      const nextIndex = from + slice.length;
      if (nextIndex < schedule.length) {
        return go({ ...body, hop: "source", accum, next_index: nextIndex }, `${label} done — ${schedule.length - nextIndex} call(s) remain`);
      }
      return finishSourcing(db, { ...body, accum }, plan, warnings, go);
    }

    /* ══════════ REPLAN (X12.2 step 3, a hop of its own) ══════════ */
    case "replan": {
      const turnId = body.turn_id!;
      await setMarker(db, body, { status: "running", started_at: now.toISOString(), hop: "replan", hop_index: hopIndex, label: "re-planning around the failure", turn_id: turnId, deadline_at: deadlineAt });
      const prep = await prepareTurn(db, {
        tenant_id: body.tenant_id, thread_id: body.thread_id, user_message: body.user_message,
        retrieved: body.retrieved, budget_tokens: body.budget_tokens, skip_reply: body.skip_reply,
      }, { existingMessageId: body.message_id!, skipSeatInference: true });
      warnings.push(...prep.warnings.splice(0));

      const attempt = body.replan_attempts + 1;
      const firstPlanLines = (body.accum as unknown as ExecutedCall[])
        .map((r) => `- ${r.capability}: ${r.status}${r.note ? ` (${r.note})` : ""}`).join("\n");
      try {
        const revision = await planRetrieval({
          message: body.user_message,
          windowSummary:
            turnWindowSummary(prep) +
            `\n\nFirst plan's outcome:\n${firstPlanLines}\n` +
            `Revise ONCE: route around the failure (alternate source) or narrow the ask. Same rules.`,
          catalogText: catalogText(),
          priorOutcomesSummary: "(see the first plan's outcome above)",
          tenantId: body.tenant_id,
          attempt,
          timeoutMs: CHAIN_PLANNER_TIMEOUT_MS,
        });
        const revisionOutcome = await recordOutcome(db, {
          tenant_id: body.tenant_id, thread_id: body.thread_id, kind: "retrieval_plan",
          payload: {
            ...revision.plan, model: revision.modelId, provider: revision.provider, usage: revision.usage,
            attempt, replanned_from: body.plan_outcome_id, prompts_version: COPILOT_PROMPTS_VERSION, turn_id: turnId,
          },
        });
        const usage = addUsage(body.planner_usage, revision.usage);
        if (revision.plan.clarify || revision.plan.calls.length === 0) {
          return go({ ...body, hop: "compose", plan_outcome_id: revisionOutcome.id, planner_usage: usage }, "the revision asks — composing");
        }
        const { prepared, dropped } = preparePlanCalls(revision.plan);
        // identical engine calls land on the resume diff as reads — the first
        // plan's results append, never replace (citations stay valid)
        return go({
          ...body, hop: "source", plan_outcome_id: revisionOutcome.id, plan: revision.plan,
          plan_model_id: revision.modelId, schedule: prepared, dropped: [...body.dropped, ...dropped] as never,
          next_index: 0, replanned: true, planner_usage: usage,
        }, "revision planned — sourcing it");
      } catch (e) {
        const usage = (e as PlannerError).usage ?? null;
        if (attempt < 3) {
          return go({ ...body, hop: "replan", replan_attempts: attempt, planner_usage: addUsage(body.planner_usage, usage) }, `re-plan attempt ${attempt} failed — retrying on a fresh hop`);
        }
        return go({
          ...body, hop: "compose",
          replan_warning: `re-plan failed (${(e as Error).message}) — composing with what the first plan produced`,
          planner_usage: addUsage(body.planner_usage, usage),
        }, "re-plan failed — composing with the first plan's results");
      }
    }

    /* ══════════ COMPOSE ══════════ */
    case "compose": {
      const turnId = body.turn_id!;
      await setMarker(db, body, { status: "running", started_at: now.toISOString(), hop: "compose", hop_index: hopIndex, label: "composing", turn_id: turnId, deadline_at: deadlineAt });

      // idempotency: the turn_usage ledger row ends the chain — a double-fired
      // or resumed compose finds it and stops (never a second assistant reply)
      const turnOutcomes = await loadTurnOutcomes(db, body.tenant_id, body.thread_id, turnId);
      if (turnOutcomes.some((o) => o.kind === "turn_usage")) {
        return { hop: body.hop, label: "already composed — a duplicate hop stopped", next: false, terminal: { ok: true, degraded: false, detail: "duplicate compose hop" }, warnings };
      }

      const prep = await prepareTurn(db, {
        tenant_id: body.tenant_id, thread_id: body.thread_id, user_message: body.user_message,
        retrieved: body.retrieved, budget_tokens: body.budget_tokens, skip_reply: body.skip_reply,
      }, { existingMessageId: body.message_id!, skipSeatInference: true });
      warnings.push(...prep.warnings.splice(0));
      if (body.replan_warning) warnings.push(body.replan_warning);

      const sourcing = body.sourcing_off ? null : reconstructSourcing(turnOutcomes, body);
      if (sourcing?.degraded) {
        // the banner + the ops incident row both live in finalizeTurn (one
        // writer, both turn shapes — X42.18c)
        warnings.push(`copilot sourcing degraded — memory-only answer (${sourcing.degraded.reason})`);
      }

      const result = await finalizeTurn(db, {
        tenant_id: body.tenant_id, thread_id: body.thread_id, user_message: body.user_message,
        retrieved: body.retrieved, budget_tokens: body.budget_tokens, skip_reply: body.skip_reply,
      }, prep, sourcing, { turn_id: turnId, hops: hopIndex, started_at: chainStartedAt });
      // prep.warnings was drained above, so result.warnings holds only
      // finalizeTurn's own (it IS the same array, continued)
      warnings.push(...result.warnings);

      await setMarker(db, body, {
        status: result.reply || body.skip_reply ? "done" : "failed",
        finished_at: new Date().toISOString(),
        hop: "compose", turn_id: turnId,
      });
      return {
        hop: body.hop, label: "composed", next: false,
        terminal: { ok: result.reply != null || body.skip_reply, degraded: sourcing?.degraded != null, detail: result.reply ? "reply persisted" : "no reply (named in warnings)" },
        warnings,
      };
    }
  }
}

/** End of a plan's source schedule: ONE context_pack (idempotent), then the
 *  replan decision, then compose. */
async function finishSourcing(
  db: SupabaseClient,
  body: ChainHopBodyT,
  plan: RetrievalPlanT,
  warnings: string[],
  go: (next: Partial<ChainHopBodyT>, label: string) => Promise<ChainHopResult>,
): Promise<ChainHopResult> {
  const turnId = body.turn_id!;
  const results = [...(body.accum as unknown as ExecutedCall[]), ...(body.dropped as unknown as ExecutedCall[])];
  // the pack is written ONCE per plan — a double-fired final hop finds it
  const existing = await loadTurnOutcomes(db, body.tenant_id, body.thread_id, turnId);
  const hasPack = existing.some((o) => o.kind === "context_pack" && (o.payload as { plan_outcome_id?: string }).plan_outcome_id === body.plan_outcome_id);
  if (results.length > 0 && !hasPack) {
    await writeContextPack(db, {
      tenantId: body.tenant_id, threadId: body.thread_id, plan,
      planOutcomeId: body.plan_outcome_id!, results, turnId,
    });
  }
  // X12.2 step 3: a capability ERROR or a nothing-usable plan earns ONE revision
  const usable = results.filter((r) => (r.status === "ok" || r.status === "reused") && r.result);
  const errored = results.filter((r) => r.status === "error");
  if (!body.replanned && plan.calls.length > 0 && (errored.length > 0 || (usable.length === 0 && results.length > 0))) {
    return go({ ...body, hop: "replan" }, "sourcing earned one re-plan (X12.2 step 3)");
  }
  return go({ ...body, hop: "compose" }, "sourcing done — composing");
}

/** Rebuild the monolith-shaped sourcing result from the chain's persisted
 *  outcomes — the compose hop's view is the database, not the hop bodies. */
export function reconstructSourcing(turnOutcomes: StageOutcome[], body: ChainHopBodyT): SourcingLoopResult | null {
  const plans = turnOutcomes.filter((o) => o.kind === "retrieval_plan");
  const packs = turnOutcomes.filter((o) => o.kind === "context_pack");
  const perCall = turnOutcomes.filter((o) => o.kind === "engine_run" || o.kind === "candidate_set" || o.kind === "draft");
  const perCallById = new Map(perCall.map((o) => [o.id, o]));
  const plannerUsage = plans.reduce((a: ModelUsage | null, o) => addUsage(a, planUsageOf(o.payload as Record<string, unknown>)), null);
  const outcomeIds = turnOutcomes.map((o) => o.id);

  const usablePlans = plans.filter((o) => !(o.payload as { degraded?: string }).degraded);
  if (usablePlans.length === 0) {
    const degraded = plans[plans.length - 1];
    if (!degraded) return null; // sourcing produced nothing at all
    const reason = (degraded.payload as { degraded?: string }).degraded ?? "unknown";
    return {
      planOutcomeId: degraded.id, plan: null, planModelId: null, results: [],
      contextPackOutcomeId: null, retrieved: [], outcomeIds,
      clarify: null,
      degraded: { reason: `planner unavailable — answering from memory only (${reason})` },
      replanned: false, plannerUsage, warnings: [`planner degraded: ${reason}`],
    };
  }

  const latestPlan = usablePlans[usablePlans.length - 1];
  const planPayload = latestPlan.payload as RetrievalPlanT & { model?: string | null };
  const latestPack = packs[packs.length - 1] ?? null;

  // every pack's fields, first plan's first (the revision's results APPEND —
  // the first plan's ids stay citable, round-1 HIGH)
  const results: ExecutedCall[] = [];
  for (const pack of packs) {
    const fields = ((pack.payload as { fields?: unknown[] }).fields ?? []) as {
      capability: string; args?: Record<string, unknown>; status: ExecutedCall["status"];
      summary: string | null; gaps: string[]; evidence_refs: string[]; outcome_id: string | null;
      result_payload?: Record<string, unknown>;
    }[];
    for (const f of fields) {
      const ownOutcome = f.outcome_id ? perCallById.get(f.outcome_id) : undefined;
      const ownResult = ownOutcome ? (ownOutcome.payload as { result?: ExecutedCall["result"] }).result : undefined;
      results.push({
        capability: f.capability,
        args: f.args ?? {},
        status: f.status,
        note: f.status === "error" || f.status === "dropped" ? f.summary : null,
        outcomeId: f.outcome_id ?? undefined,
        result: ownResult ?? (f.summary != null || f.result_payload
          ? { summary: f.summary ?? "", payload: f.result_payload ?? {}, gaps: f.gaps ?? [], evidence_refs: f.evidence_refs ?? [] }
          : undefined),
      });
    }
  }

  return {
    planOutcomeId: latestPlan.id,
    plan: {
      ask_type: planPayload.ask_type, calls: planPayload.calls ?? [],
      inferences: planPayload.inferences ?? [], not_fetching: planPayload.not_fetching ?? [],
      clarify: planPayload.clarify ?? null, stretch: planPayload.stretch ?? null,
    },
    planModelId: planPayload.model ?? body.plan_model_id ?? null,
    results,
    contextPackOutcomeId: latestPack?.id ?? null,
    retrieved: retrievedFromResults(results, latestPlan.id, latestPack?.id ?? null),
    outcomeIds,
    clarify: planPayload.clarify ?? null,
    degraded: null,
    replanned: usablePlans.length > 1,
    plannerUsage,
    warnings: [],
  };
}
