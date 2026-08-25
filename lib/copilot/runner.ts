import type { SupabaseClient } from "@supabase/supabase-js";
import { recordOutcome } from "@/lib/chat/store";
import type { StageOutcome } from "@/lib/chat/types";
import { getCapability, catalogText, shadowScore, type CapabilityContext, type CapabilityResult } from "@/lib/copilot/registry";
import { PLAN_TEMPLATES, MAX_CAPABILITY_CALLS, MAX_ENGINE_RUNS } from "@/lib/copilot/plans";
import { runReasoningTurn, isMatchingTurn } from "@/lib/copilot/reasoning-turn";
import { planRetrieval, PlannerError, type RetrievalPlanT } from "@/lib/copilot/planner";
import { COPILOT_PROMPTS_VERSION } from "@/lib/copilot/prompts";

/** X12.2's wall-clock sub-budget per capability call (the turn already owns
 *  the 280s reply timeout — a single hung call must degrade inside it). */
export const CAPABILITY_TIMEOUT_MS = 45_000;

/**
 * X12.2 step 2 — EXECUTE, the deterministic runner. The model proposes
 * (retrieval_plan); this code disposes: validates every call against the
 * registry's own zod schema, reuses fresh same-input outcomes before running
 * an engine, runs independent calls in parallel, caps the turn, persists
 * every result as a stage outcome, and assembles the context_pack — every
 * field with its source id, its gaps declared (§3.2 parity, X12.8.1).
 *
 * Degrade is loud at every rung (X12.2 step 5): planner failure → memory-only
 * labeled; unknown capability / bad args / handler error → the capability's
 * absence is NAMED in the context pack and the reply's gap notes, never
 * silently absent. Nothing in this module calls a model.
 */

export interface SourcingLoopInput {
  /** the turn's RLS-scoped client */
  db: SupabaseClient;
  tenantId: string;
  threadId: string;
  deskId: string | null;
  userMessage: string;
  /** the assembled window, summarized (planner context) */
  windowSummary: string;
  /** prior stage outcomes on this thread (reuse-before-fetch) */
  priorOutcomes: StageOutcome[];
  threadIsPrivate?: boolean;
  linkedRefs?: CapabilityContext["linkedRefs"];
  /** injected plan (tests, or a caller that already planned) — skips the planner call */
  plan?: RetrievalPlanT;
  planModelId?: string;
  now?: Date;
  /** per-call wall-clock budget (tests inject a small one) */
  capabilityTimeoutMs?: number;
  /** planner wall-clock budget override — the chained chat path gives its PLAN
   *  hop ~240 s (X42.18a); the legacy default stays 90 s. The trace door runs
   *  headless with its own 300 s, so it passes the generous figure. */
  plannerTimeoutMs?: number;
  /** ladder attempt override (X42.18a): 1-2 = the K3 backbone, 3+ = the
   *  dead-man's model. The trace door passes 3 when the backbone is degraded
   *  (observed: provider timeouts across every extract worker) — an audit run
   *  should not fail on the primary vendor's bad night. */
  plannerAttempt?: number;
  /** The replan recursion re-enters this loop with input.plan SET, and the
   *  reasoning gate read !input.plan — so a REPLANNED matching turn silently
   *  skipped the evaluator (trace 4: run_matching executed in the revision,
   *  zero reason hops, no warning). The recursion passes this explicitly. */
  allowReasoningOnInjectedPlan?: boolean;
  /** trace capture (the turn-trace audit door): the planner's exact prompt and
   *  raw plan, per resolution path. Telemetry never stores content; this is
   *  how the desk sees what the planner was asked. */
  onPlan?: (e: { path: "planned" | "replanned" | "reused-retry" | "injected"; prompt: { system: string; user: string } | null; plan: RetrievalPlanT; modelId: string | null }) => void;
  /** trace passthroughs to the reasoning seat (wrap the real ports to capture) */
  reasonPort?: Parameters<typeof runReasoningTurn>[0]["reasonPort"];
  behaviorPort?: Parameters<typeof runReasoningTurn>[0]["behaviorPort"];
}

/**
 * X20.2: retry-grammar asks ("try again", a same-intent re-ask) reuse the
 * thread's persisted plan and skip the planner call ENTIRELY — zero timeout
 * exposure, zero cost. The grammar is deliberately small and whole-message:
 * a long message is a new ask, not a retry.
 */
export function isRetryAsk(message: string): boolean {
  const t = message.trim().toLowerCase().replace(/\s+/g, " ");
  // a pure-punctuation poke ("?", "?!", "…") IS a retry nudge
  if (/^[?!.\s…]+$/.test(t)) return true;
  const core = t.replace(/[.,!?…\s]+$/g, "").replace(/,/g, "");
  if (core.length > 40) return false;
  return /^(please )?(try again|try once more|again|retry|re-try|once more|one more time|one more|repeat|go again|re-ask|same ask|same question|still waiting|any answer|any luck|any news|what happened|ok go on|go on|continue|and|well)$/.test(core);
}

/**
 * The thread's newest USABLE persisted plan (a degraded plan outcome proves
 * nothing about the intent). Returns the plan, its model id, and the outcome
 * it was reused FROM — the reuse is re-persisted with `reused_from` so the
 * audit trail and the citation chain both hold.
 */
export function latestUsablePlan(outcomes: StageOutcome[]): { plan: RetrievalPlanT; modelId: string | null; reusedFrom: string } | null {
  const sorted = [...outcomes].sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const o of sorted) {
    if (o.kind !== "retrieval_plan") continue;
    const p = o.payload as {
      degraded?: string; ask_type?: RetrievalPlanT["ask_type"]; calls?: RetrievalPlanT["calls"];
      inferences?: string[]; not_fetching?: string[]; clarify?: string | null; stretch?: string | null; model?: string | null;
    };
    if (p.degraded || !p.ask_type) continue;
    return {
      plan: {
        ask_type: p.ask_type,
        calls: p.calls ?? [],
        inferences: p.inferences ?? [],
        not_fetching: p.not_fetching ?? [],
        clarify: p.clarify ?? null,
        stretch: p.stretch ?? null,
      },
      modelId: p.model ?? null,
      reusedFrom: o.id,
    };
  }
  return null;
}

export interface RetrievedUnit {
  id: string;
  kind: string;
  text: string;
  weight: number;
}

export interface SourcingLoopResult {
  /** vendor-billed tokens for the plan(s) — planner + any replan (X21.7) */
  plannerUsage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cache_read_tokens: number } | null;
  /** the retrieval_plan outcome id (always persisted, even on degrade) */
  planOutcomeId: string | null;
  plan: RetrievalPlanT | null;
  planModelId: string | null;
  /** capability results, one per executed call (failures included, named) */
  results: ExecutedCall[];
  /** the context_pack outcome (null only when the plan itself degraded) */
  contextPackOutcomeId: string | null;
  /** units for the reply window — real stage-outcome ids, citable */
  retrieved: RetrievedUnit[];
  /** EVERY outcome id persisted this turn (plans, packs, engine runs,
   *  candidate sets, drafts — across a replan too): the turn's citation
   *  eligibility set. First-plan ids survive a replan (round-1 HIGH: a
   *  reassigned pack id orphaned real citations as "forged provenance"). */
  outcomeIds: string[];
  /** one clarifying question, when the plan asks instead of fetching */
  clarify: string | null;
  /** memory-only degrade: the planner could not plan — named, never silent */
  degraded: { reason: string } | null;
  replanned: boolean;
  warnings: string[];
  /** X43.3 — the reasoning trace for matching turns: every sufficiency
   *  verdict in order, everything the seat commissioned, and why the loop
   *  stopped. Absent on non-matching turns, which keep the old path. */
  reasoning?: {
    seat: "shipowner" | "charterer";
    seat_basis: string;
    goal: string;
    verdicts: import("@/lib/copilot/reasoning-loop").SufficiencyOutcome[];
    added_calls: import("@/lib/copilot/reasoning-loop").AdditionalCall[];
    /** X43.4a — one per candidate on the FULL list, each with its cited evidence */
    behavior_verdicts: import("@/lib/copilot/reasoning-loop").BehaviorVerdict[];
    /** verdicts refused: forged provenance, or an assertion with no evidence */
    forged: import("@/lib/copilot/reasoning-loop").ForgedDrop[];
    /** authority refusals — promotions past a hard gate, vessels added by assertion */
    authority_refusals: string[];
    passes: number;
    exit: string;
    exit_note: string;
    tokens_spent: number;
  } | null;
}

export interface ExecutedCall {
  capability: string;
  args: Record<string, unknown>;
  status: "ok" | "error" | "reused" | "dropped";
  note: string | null;
  result?: CapabilityResult;
  outcomeId?: string;
}

/** deterministic args identity for the reuse lookup (sorted keys, stable). */
export function argsHash(args: Record<string, unknown>): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sort(x)]))
    : v;
  return JSON.stringify(sort(args));
}

/** the outcome kind each capability class persists (X12.8.2's chain). */
function outcomeKindFor(capability: string): "engine_run" | "candidate_set" | "draft" | null {
  if (capability === "run_matching" || capability === "run_cargo_matching") return "candidate_set";
  if (capability === "propose_outreach" || capability === "draft_cp_clause") return "draft";
  const cap = getCapability(capability);
  if (cap?.class === "engine") return "engine_run";
  return null; // read class rolls into the context_pack, not individual outcomes
}

/**
 * Reuse lookup (X12.8.3): thread-first, then deal-linked. A fresh same-input
 * outcome is a READ, not a re-run; past the capability's freshness half-life
 * it is re-run, not trusted.
 */
async function findReusableOutcome(
  db: SupabaseClient,
  tenantId: string,
  threadId: string,
  capability: string,
  hash: string,
  freshnessHours: number,
  linkedRefs: CapabilityContext["linkedRefs"],
  now: Date,
): Promise<StageOutcome | null> {
  if (freshnessHours <= 0) return null; // claim math and drafts are never reused
  const freshAfter = new Date(now.getTime() - freshnessHours * 3600_000).toISOString();
  const threads = [threadId];
  // deal-linked: other threads of this tenant sharing a linked ref (vessel imo,
  // negotiation, cargo order) — §3.2's cross-inquiry reuse. P&C-flagged
  // threads are NEVER in the pool: a flagged thread's pre-flag outcomes must
  // not leak into sibling threads through the reuse path (round-1 HIGH).
  if (linkedRefs) {
    const keys = Object.entries(linkedRefs).filter(([, v]) => v != null);
    for (const [k, v] of keys) {
      // jsonb containment is type-strict and BOTH forms exist in the wild
      // (the threads route accepts any JSON type for vessel_imo) — a numeric
      // value is queried as number AND as string, or one stored form's
      // threads silently never match (round-2 residual)
      const forms: unknown[] = typeof v === "string" && /^\d+$/.test(v) ? [Number(v), v] : [v];
      for (const form of forms) {
        const { data, error } = await db.from("chat_threads")
          .select("id")
          .eq("tenant_id", tenantId)
          .eq("private", false)
          .contains("linked_refs", { [k]: form })
          .limit(10);
        if (error) break; // reuse is an optimization — a failed lookup must not fail the turn
        for (const t of data ?? []) {
          if (!threads.includes(t.id as string)) threads.push(t.id as string);
        }
      }
    }
  }
  const { data, error } = await db.from("stage_outcomes")
    .select("id, thread_id, kind, payload, created_at")
    .eq("tenant_id", tenantId)
    .in("thread_id", threads)
    .eq("payload->>capability", capability)
    .eq("payload->>args_hash", hash)
    .gte("created_at", freshAfter)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) return null;
  return (data as StageOutcome | null) ?? null;
}

export interface PreparedCall { capability: string; args: Record<string, unknown>; why: string | null }

/**
 * Validate + cap a plan's calls against the registry's own zod schemas
 * (X12.2 step 2's deterministic half). Extracted for the X42.18 chained
 * turn: the PLAN hop validates once and the SOURCE hops execute the
 * schedule. Pure — no DB, no model.
 */
/** A rejection that TEACHES. The first live turn-trace showed the planner
 *  failing run_matching in BOTH plans on `option_direction: "OO"` / `"owner"`
 *  — and the note said only "Invalid input", so the replan repeated the same
 *  class of mistake. Zod v4's issue carries the path and (for enums) the
 *  expected values; the note now names both, so a replan can self-correct. */
export function argRejectionNote(error: { issues: unknown[] }): string {
  const parts = (error.issues as { path?: (string | number | symbol)[]; message?: string; values?: unknown[]; expected?: unknown }[]).slice(0, 3).map((i) => {
    const field = (i.path ?? []).map(String).join(".") || "(root)";
    const msg = i.message ?? "invalid";
    // zod v4's enum message already names the expected values — no double-say
    const expected = /expected/i.test(msg) ? ""
      : Array.isArray(i.values) && i.values.length
      ? ` — expected one of: ${i.values.map((v) => JSON.stringify(v)).join(" | ")}`
      : i.expected != null ? ` — expected ${String(i.expected)}` : "";
    return `${field}: ${msg}${expected}`;
  });
  return `args rejected: ${parts.join("; ")}`;
}

export function preparePlanCalls(plan: RetrievalPlanT): { prepared: PreparedCall[]; dropped: ExecutedCall[]; warnings: string[] } {
  const warnings: string[] = [];
  const prepared: PreparedCall[] = [];
  const dropped: ExecutedCall[] = [];
  let engineRuns = 0;
  // calls past the cap are DROPPED AND NAMED — every other drop class is
  // named per-call; the slice was the one silent class (round-1 MEDIUM)
  for (const call of plan.calls.slice(MAX_CAPABILITY_CALLS)) {
    dropped.push({ capability: call.capability, args: call.args, status: "dropped", note: `over the call cap (${MAX_CAPABILITY_CALLS})` });
  }
  if (plan.calls.length > MAX_CAPABILITY_CALLS) {
    warnings.push(`plan had ${plan.calls.length} calls — capped at ${MAX_CAPABILITY_CALLS}; the dropped ones are named in the context pack`);
  }
  for (const call of plan.calls.slice(0, MAX_CAPABILITY_CALLS)) {
    const cap = getCapability(call.capability);
    if (!cap) {
      dropped.push({ capability: call.capability, args: call.args, status: "dropped", note: `unknown capability — not in the registry` });
      continue;
    }
    const parsed = cap.input.safeParse(call.args);
    if (!parsed.success) {
      dropped.push({ capability: call.capability, args: call.args, status: "dropped", note: argRejectionNote(parsed.error) });
      continue;
    }
    // the engine cap counts VALIDATED calls; reuse is a READ and spends
    // nothing (round-1 MEDIUM: a dead or reusable call used to burn the cap)
    if (cap.class === "engine") {
      engineRuns++;
      if (engineRuns > MAX_ENGINE_RUNS) {
        dropped.push({ capability: call.capability, args: call.args, status: "dropped", note: `over the engine cap (${MAX_ENGINE_RUNS}) — dropped, NOT substituted` });
        continue;
      }
    }
    prepared.push({ capability: call.capability, args: call.args, why: call.why });
  }
  return { prepared, dropped, warnings };
}

/** Everything one capability execution needs — the runner's closure, made
 *  explicit so the chained turn's SOURCE hops execute one slice each. */
export interface ExecuteCallEnv {
  db: SupabaseClient;
  tenantId: string;
  threadId: string;
  deskId: string | null;
  threadIsPrivate: boolean;
  linkedRefs: CapabilityContext["linkedRefs"];
  now: Date;
  capabilityTimeoutMs?: number;
  planModelId: string | null;
  /** X42.18: the chained turn tags every outcome it persists — a killed or
   *  double-fired hop diffs planned calls against persisted outcomes by
   *  (turn_id, capability, args_hash) and RESUMES, never restarts. */
  turnId?: string;
}

/** One capability call: reuse-before-run, wall-clock sub-budget, per-call
 *  outcome persistence. Failures return as named ExecutedCall errors, never
 *  throw — one bad call must not kill its batchmates. */
export async function executeCapabilityCall(env: ExecuteCallEnv, p: PreparedCall): Promise<ExecutedCall> {
  const cap = getCapability(p.capability)!;
  const ctxBase: Omit<CapabilityContext, "now"> = {
    db: env.db,
    tenantId: env.tenantId,
    deskId: env.deskId,
    threadIsPrivate: env.threadIsPrivate,
    linkedRefs: env.linkedRefs ?? null,
    turnId: env.turnId ?? null, // X55.4: the lane capability keys its phase-drive branch on the loop's `loop:<id>` stamp
  };
  let hash: string;
  try {
    hash = argsHash(p.args);
  } catch (e) {
    // an injected plan can carry unhashable args (BigInt/circular) — one bad
    // args object must not kill the whole loop (round-1 LOW)
    return { capability: p.capability, args: p.args, status: "dropped", note: `args unhashable (${(e as Error).message}) — call dropped` };
  }
  // reuse before running — a READ, not a re-run (engine AND draft classes;
  // a 0h freshness disables reuse by construction). P&C: reuse never fires
  // on a flagged thread, and flagged threads are never in the linked pool —
  // the handlers' boundary must not be bypassed by the reuse path (r1 HIGH)
  if (cap.class === "engine" || cap.class === "draft") {
    const reused = env.threadIsPrivate
      ? null
      : await findReusableOutcome(env.db, env.tenantId, env.threadId, p.capability, hash, cap.freshnessHours, env.linkedRefs ?? null, env.now);
    if (reused) {
      return {
        capability: p.capability, args: p.args, status: "reused",
        note: `reused outcome ${reused.id.slice(0, 8)} from ${reused.created_at.slice(0, 10)} (fresh within ${cap.freshnessHours}h)`,
        outcomeId: reused.id,
        result: (reused.payload as { result?: CapabilityResult }).result,
      };
    }
  }
  try {
    // X12.2's wall-clock sub-budget: a hung capability degrades loudly
    // inside the turn, never rides to the platform's 504 (round-1 MEDIUM).
    // X42.18: a heavy engine call in its OWN hop gets the generous budget.
    // per-capability override first (a model-batch engine like sieve_recheck
    // cannot finish in 45 s — trace 4 and 5 both timed it out), then the
    // env's (tests), then the default
    const timeoutMs = cap.timeoutMs ?? env.capabilityTimeoutMs ?? CAPABILITY_TIMEOUT_MS;
    const result = await Promise.race([
      cap.handler(p.args, { ...ctxBase, now: env.now }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`capability timed out at ${timeoutMs / 1000}s`)), timeoutMs)),
    ]);
    const kind = outcomeKindFor(p.capability);
    let outcomeId: string | undefined;
    if (kind) {
      const outcome = await recordOutcome(env.db, {
        tenant_id: env.tenantId,
        thread_id: env.threadId,
        kind,
        payload: {
          capability: p.capability, args_hash: hash, args: p.args, why: p.why, result, model: env.planModelId,
          // X21.2 Phase 1: the shadow score, LOGGED ONLY — the allocator is
          // watching, not deciding (cure ladders and doctrines unchanged)
          shadow: shadowScore(cap.voi),
          ...(env.turnId ? { turn_id: env.turnId } : {}),
        },
      });
      outcomeId = outcome.id;
    }
    return { capability: p.capability, args: p.args, status: "ok", note: null, result, outcomeId };
  } catch (e) {
    return {
      capability: p.capability, args: p.args, status: "error",
      note: `${(e as Error).message} — this capability's absence is named, not hidden`,
    };
  }
}

/** X12.8.1: every field with source + gaps, as ONE outcome. Returns the pack
 *  id, or null when there is nothing to pack.
 *  X42.18: fields also carry `args` and — for read-class results, which have
 *  no per-call outcome row — `result_payload` (≤16 KB), so the chained turn's
 *  COMPOSE hop rebuilds the full sourcing state from the database alone. */
export async function writeContextPack(
  db: SupabaseClient,
  args: { tenantId: string; threadId: string; plan: RetrievalPlanT; planOutcomeId: string; results: ExecutedCall[]; turnId?: string },
): Promise<string | null> {
  const fields = args.results.map((r) => {
    // read-class only: engine/draft/candidate payloads live on their own
    // outcome rows (referenced by outcome_id) — duplicating them here would
    // double the write for the biggest payloads in the system
    const inlinePayload = r.outcomeId == null && r.result?.payload != null &&
        JSON.stringify(r.result.payload).length <= 16_384
      ? r.result.payload
      : undefined;
    return {
      capability: r.capability,
      args_hash: argsHash(r.args),
      args: r.args,
      status: r.status,
      summary: r.result?.summary ?? r.note ?? null,
      gaps: r.result?.gaps ?? (r.note ? [r.note] : []),
      evidence_refs: r.result?.evidence_refs ?? [],
      outcome_id: r.outcomeId ?? null,
      ...(inlinePayload !== undefined ? { result_payload: inlinePayload } : {}),
      sourced: r.status === "reused" ? "reused" : r.status === "ok" ? "sourced" : "absent",
      // X21.2 Phase 1: the shadow score per call, logged for the future allocator
      shadow: shadowScore(getCapability(r.capability)?.voi),
    };
  });
  if (fields.length === 0) return null;
  const allGaps = fields.flatMap((f) => f.gaps.map((g) => `${f.capability}: ${g}`));
  const pack = await recordOutcome(db, {
    tenant_id: args.tenantId,
    thread_id: args.threadId,
    kind: "context_pack",
    payload: {
      fields, gaps: allGaps, ask_type: args.plan.ask_type, plan_outcome_id: args.planOutcomeId,
      prompts_version: COPILOT_PROMPTS_VERSION,
      ...(args.turnId ? { turn_id: args.turnId } : {}),
    },
  });
  return pack.id;
}

/** Retrieved units for the reply window (real outcome ids — citable; a failed
 *  or dropped capability is NAMED IN THE WINDOW at half weight, X12.2 step 5). */
export function retrievedFromResults(results: ExecutedCall[], planOutcomeId: string, contextPackOutcomeId: string | null): RetrievedUnit[] {
  const retrieved: RetrievedUnit[] = [];
  for (const r of results) {
    if ((r.status === "ok" || r.status === "reused") && r.result) {
      retrieved.push({
        id: r.outcomeId ?? contextPackOutcomeId ?? planOutcomeId,
        kind: r.capability,
        text: r.result.summary,
        weight: r.status === "reused" ? 0.5 : 1,
      });
      continue;
    }
    if ((r.status === "error" || r.status === "dropped") && r.note) {
      retrieved.push({
        id: contextPackOutcomeId ?? planOutcomeId,
        kind: "gap",
        text: `${r.capability}: unavailable — ${r.note}`,
        weight: 0.3,
      });
    }
  }
  return retrieved;
}

/** The planner-facing summary of prior outcomes (reuse before fetching). */
export function priorOutcomesSummary(outcomes: StageOutcome[]): string {
  return outcomes.length
    ? outcomes.map((o) => `[${o.kind} ${o.id.slice(0, 8)}] ${JSON.stringify(o.payload).slice(0, 200)}`).join("\n")
    : "(none)";
}

export async function runSourcingLoop(input: SourcingLoopInput): Promise<SourcingLoopResult> {
  const now = input.now ?? new Date();
  const warnings: string[] = [];

  // ---- 1. PLAN (persisted first — the plan itself is citable, X12.2 step 1)
  let plan: RetrievalPlanT;
  let planModelId: string | null = input.planModelId ?? null;
  let reusedFrom: string | null = null;
  let plannerUsage: SourcingLoopResult["plannerUsage"] = null;
  // X20.2: a retry ask in a planned thread NEVER pays the planner again —
  // the persisted plan is the plan (the production incident: planner timeout
  // on a retry, in a thread already holding the answer's plan)
  const retryPlan = !input.plan && isRetryAsk(input.userMessage) ? latestUsablePlan(input.priorOutcomes) : null;
  if (input.plan) {
    plan = input.plan;
    input.onPlan?.({ path: "injected", prompt: null, plan, modelId: planModelId });
  } else if (retryPlan) {
    plan = retryPlan.plan;
    planModelId = retryPlan.modelId;
    reusedFrom = retryPlan.reusedFrom;
    warnings.push(`retry ask — the thread's persisted plan is reused (X20.2): no planner call, zero timeout exposure, cited from ${retryPlan.reusedFrom.slice(0, 8)}`);
    input.onPlan?.({ path: "reused-retry", prompt: null, plan, modelId: planModelId });
  } else {
    try {
      const planned = await planRetrieval({
        message: input.userMessage,
        windowSummary: input.windowSummary,
        catalogText: catalogText(),
        priorOutcomesSummary: priorOutcomesSummary(input.priorOutcomes),
        tenantId: input.tenantId,
        ...(input.plannerTimeoutMs != null ? { timeoutMs: input.plannerTimeoutMs } : {}),
        ...(input.plannerAttempt != null ? { attempt: input.plannerAttempt } : {}),
      });
      plan = planned.plan;
      planModelId = planned.modelId;
      input.onPlan?.({ path: "planned", prompt: planned.prompt, plan, modelId: planned.modelId });
      plannerUsage = planned.usage ?? null;
    } catch (e) {
      plannerUsage = (e as PlannerError).usage ?? null; // burned tokens count even on the degrade path
      const reason = e instanceof PlannerError ? e.message : `planner call failed: ${(e as Error).message}`;
      const planOutcome = await recordOutcome(input.db, {
        tenant_id: input.tenantId,
        thread_id: input.threadId,
        kind: "retrieval_plan",
        payload: { degraded: reason, prompts_version: COPILOT_PROMPTS_VERSION },
      });
      return {
        planOutcomeId: planOutcome.id,
        plan: null,
        planModelId: null,
        results: [],
        contextPackOutcomeId: null,
        retrieved: [],
        outcomeIds: [planOutcome.id],
        clarify: null,
        degraded: { reason: `planner unavailable — answering from memory only (${reason})` },
        replanned: false,
        plannerUsage, // the failed call's burned tokens still count
        warnings: [`planner degraded: ${reason}`],
      };
    }
  }

  // plan-level validation: the taxonomy guides, the runner enforces — for
  // INJECTED plans too (they bypass planRetrieval's own checks). The XOR
  // here matches the planner's: the question wins, calls drop with a note.
  if (plan.clarify && plan.calls.length > 0) {
    plan = { ...plan, calls: [], stretch: `${plan.stretch ?? ""} [clarify-XOR violated by the injected plan: calls dropped]`.trim() };
    warnings.push("injected plan violated clarify-XOR — calls dropped, the question wins");
  }
  const template = PLAN_TEMPLATES[plan.ask_type];
  if (!template) warnings.push(`plan named an unknown ask type "${plan.ask_type}" — proceeding without a template`);

  const planOutcome = await recordOutcome(input.db, {
    tenant_id: input.tenantId,
    thread_id: input.threadId,
    kind: "retrieval_plan",
    payload: {
      ask_type: plan.ask_type,
      calls: plan.calls,
      inferences: plan.inferences,
      not_fetching: plan.not_fetching,
      clarify: plan.clarify,
      stretch: plan.stretch,
      model: planModelId,
      prompts_version: COPILOT_PROMPTS_VERSION,
      ...(reusedFrom ? { reused_from: reusedFrom } : {}),
    },
  });

  if (plan.clarify) {
    return {
      planOutcomeId: planOutcome.id,
      plan,
      planModelId,
      results: [],
      contextPackOutcomeId: null,
      retrieved: [],
      outcomeIds: [planOutcome.id],
      clarify: plan.clarify,
      degraded: null,
      replanned: false,
      plannerUsage, // X21.7: a clarifying plan's tokens are billed too
      warnings,
    };
  }

  // ---- 2. validate + cap, then execute in parallel (one failure never kills the turn)
  const { prepared, dropped, warnings: capWarnings } = preparePlanCalls(plan);
  warnings.push(...capWarnings);
  const executeEnv: ExecuteCallEnv = {
    db: input.db, tenantId: input.tenantId, threadId: input.threadId, deskId: input.deskId,
    threadIsPrivate: input.threadIsPrivate ?? false, linkedRefs: input.linkedRefs ?? null,
    now, capabilityTimeoutMs: input.capabilityTimeoutMs, planModelId,
  };
  const executed = await Promise.all(prepared.map((p) => executeCapabilityCall(executeEnv, p)));

  const results: ExecutedCall[] = [...executed, ...dropped];

  // ---- 3. context_pack (X12.8.1): every field with source + gaps, as ONE outcome
  const contextPackOutcomeId = await writeContextPack(input.db, {
    tenantId: input.tenantId, threadId: input.threadId, plan, planOutcomeId: planOutcome.id, results,
  });

  // ---- 4. retrieved units for the reply window (real outcome ids — citable)
  const retrieved = retrievedFromResults(results, planOutcome.id, contextPackOutcomeId);

  // the full citation set: first plan + every pack + every per-call outcome —
  // across a replan too (round-1 HIGH: reassigning the pack id orphaned the
  // first plan's real citations as "forged provenance")
  const outcomeIds = [
    planOutcome.id,
    ...(contextPackOutcomeId ? [contextPackOutcomeId] : []),
    ...results.map((r) => r.outcomeId).filter((id): id is string => !!id),
  ];

  // ---- 5. one re-plan, max (X12.2 step 3): a capability ERROR (not mere
  // emptiness) or a plan that produced nothing usable earns one revision
  const usable = results.filter((r) => (r.status === "ok" || r.status === "reused") && r.result);
  const errored = results.filter((r) => r.status === "error");
  let replanned = false;

  // ---- 4b. X43.3 — THE REASONING LOOP, for matching turns.
  //
  // This is the seat the audit found missing: "nothing between execution and
  // composition thinks today". For a tonnage_screening / match_run ask the
  // turn no longer ends at one blind re-plan fed a flat status list — the
  // reasoning seat reads the ACTUAL payloads, judges count and coverage, and
  // commissions more instruments until it judges the goal served or the
  // budget is spent. The chain-era re-plan cap never bound THIS path
  // (X43.3.7), and with X55.4 the constant itself is dead: the resolution
  // path is the X51 loop, bounded by budgets — never step counts. Every other
  // ask type keeps the thin template and the single revision below (X43.2.2).
  let reasoning: Awaited<ReturnType<typeof runReasoningTurn>> = null;
  if ((!input.plan || input.allowReasoningOnInjectedPlan === true) && isMatchingTurn(results)) {
    try {
      reasoning = await runReasoningTurn({
        db: input.db, tenantId: input.tenantId, threadId: input.threadId,
        userMessage: input.userMessage, results, env: executeEnv,
        linkedRefs: input.linkedRefs ?? null,
        tokensSpent: plannerUsage?.total_tokens ?? 0,
        ...(input.reasonPort ? { reasonPort: input.reasonPort } : {}),
        ...(input.behaviorPort ? { behaviorPort: input.behaviorPort } : {}),
      });
    } catch (e) {
      // the loop is an ADDITION: if the seat fails, the turn still answers
      // from what the plan already gathered, and says the reasoning was lost
      warnings.push(`the reasoning seat failed (${(e as Error).message.slice(0, 160)}) — answering from the plan's own results, unjudged`);
    }
    if (reasoning) {
      results.push(...reasoning.addedResults);
      outcomeIds.push(...reasoning.addedOutcomeIds);
      for (const w of reasoning.loop.verdicts.slice(0, 1)) {
        if (w.verdict === "clarify" && w.question) warnings.push(`the seat asks: ${w.question}`);
      }
      if (reasoning.loop.exit === "budget_exhausted") warnings.push(reasoning.loop.exitNote);
      // forged provenance and refused promotions are DESK-VISIBLE, not swallowed
      for (const f of reasoning.forged.slice(0, 5)) warnings.push(`verdict dropped — ${f.vessel}: ${f.reason}`);
      for (const r of reasoning.authorityRefusals.slice(0, 5)) warnings.push(r);
    }
  }

  // X55.4: the chain-era re-plan counter is dead with the chain — the
  // one-revision doctrine here survives on the `!input.plan` guard (the
  // recursion below sets it, so a revision can never earn a revision), and
  // the `!reasoning` gate keeps it off the resolution path, which is the X51
  // loop now.
  if (!reasoning && !input.plan && plan.calls.length > 0 && (errored.length > 0 || (usable.length === 0 && results.length > 0))) {
    try {
      const revision = await planRetrieval({
        message: input.userMessage,
        windowSummary:
          input.windowSummary +
          `\n\nFirst plan's outcome:\n${results.map((r) => `- ${r.capability}: ${r.status}${r.note ? ` (${r.note})` : ""}`).join("\n")}\n` +
          `Revise ONCE: route around the failure (alternate source) or narrow the ask. Same rules.`,
        catalogText: catalogText(),
        priorOutcomesSummary: "(see the first plan's outcome above)",
        tenantId: input.tenantId,
      });
      replanned = true;
      input.onPlan?.({ path: "replanned", prompt: revision.prompt, plan: revision.plan, modelId: revision.modelId });
      // X21.7: the replan's tokens are billed too — merge them into the
      // ledger, never leave the first plan carrying the whole turn's cost
      if (revision.usage) {
        plannerUsage = {
          prompt_tokens: (plannerUsage?.prompt_tokens ?? 0) + revision.usage.prompt_tokens,
          completion_tokens: (plannerUsage?.completion_tokens ?? 0) + revision.usage.completion_tokens,
          total_tokens: (plannerUsage?.total_tokens ?? 0) + revision.usage.total_tokens,
          cache_read_tokens: (plannerUsage?.cache_read_tokens ?? 0) + revision.usage.cache_read_tokens,
        };
      }
      if (revision.plan.calls.length > 0 && !revision.plan.clarify) {
        // the revision executes wholesale (input.plan set → the planner is not
        // called again, so the replan budget cannot recurse); identical engine
        // calls land on the reuse lookup, read re-runs are cheap by design
        const revised = await runSourcingLoop({ ...input, plan: revision.plan, planModelId: revision.modelId, now, allowReasoningOnInjectedPlan: true });
        // merge: the revision's results append (never replace) — the first
        // plan's outcomes stay persisted and citable, and its ids stay eligible
        results.push(...revised.results);
        retrieved.push(...revised.retrieved);
        outcomeIds.push(...revised.outcomeIds);
        warnings.push(...revised.warnings);
      } else if (revision.plan.clarify) {
        // the revision asked the question — the citation must name the plan
        // that asked it, so the revision's plan is persisted BEFORE returning
        // (round-1 MEDIUM: the reply used to cite the first plan, whose
        // payload carries clarify: null)
        const revisionOutcome = await recordOutcome(input.db, {
          tenant_id: input.tenantId,
          thread_id: input.threadId,
          kind: "retrieval_plan",
          payload: { ...revision.plan, model: revision.modelId, replanned_from: planOutcome.id, prompts_version: COPILOT_PROMPTS_VERSION },
        });
        return {
          planOutcomeId: revisionOutcome.id, plan, planModelId, results, contextPackOutcomeId, retrieved,
          outcomeIds: [...outcomeIds, revisionOutcome.id],
          clarify: revision.plan.clarify, degraded: null, replanned, plannerUsage, warnings,
        };
      }
    } catch (e) {
      warnings.push(`re-plan failed (${(e as Error).message}) — composing with what the first plan produced`);
    }
  }

  return {
    planOutcomeId: planOutcome.id,
    plan,
    planModelId,
    results,
    contextPackOutcomeId,
    retrieved,
    outcomeIds,
    clarify: null,
    degraded: null,
    replanned,
    reasoning: reasoning
      ? {
          seat: reasoning.seat, seat_basis: reasoning.seatBasis, goal: reasoning.goal,
          verdicts: reasoning.loop.verdicts, added_calls: reasoning.loop.addedCalls,
          behavior_verdicts: reasoning.behaviorVerdicts,
          forged: reasoning.forged,
          authority_refusals: reasoning.authorityRefusals,
          passes: reasoning.loop.passes, exit: reasoning.loop.exit,
          exit_note: reasoning.loop.exitNote, tokens_spent: reasoning.loop.tokensSpent,
        }
      : null,
    plannerUsage,
    warnings,
  };
}
