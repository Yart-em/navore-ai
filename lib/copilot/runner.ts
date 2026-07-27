import type { SupabaseClient } from "@supabase/supabase-js";
import { recordOutcome } from "@/lib/chat/store";
import type { StageOutcome } from "@/lib/chat/types";
import { getCapability, catalogText, type CapabilityContext, type CapabilityResult } from "@/lib/copilot/registry";
import { PLAN_TEMPLATES, MAX_CAPABILITY_CALLS, MAX_ENGINE_RUNS, MAX_REPLANS } from "@/lib/copilot/plans";
import { planRetrieval, PlannerError, type RetrievalPlanT } from "@/lib/copilot/planner";
import { COPILOT_PROMPTS_VERSION } from "@/lib/copilot/prompts";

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
}

export interface RetrievedUnit {
  id: string;
  kind: string;
  text: string;
  weight: number;
}

export interface SourcingLoopResult {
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
  /** one clarifying question, when the plan asks instead of fetching */
  clarify: string | null;
  /** memory-only degrade: the planner could not plan — named, never silent */
  degraded: { reason: string } | null;
  replanned: boolean;
  warnings: string[];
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
  // negotiation, cargo order) — §3.2's cross-inquiry reuse
  if (linkedRefs) {
    const keys = Object.entries(linkedRefs).filter(([, v]) => v != null);
    for (const [k, v] of keys) {
      const { data, error } = await db.from("chat_threads")
        .select("id")
        .eq("tenant_id", tenantId)
        .contains("linked_refs", { [k]: v })
        .limit(10);
      if (error) break; // reuse is an optimization — a failed lookup must not fail the turn
      for (const t of data ?? []) {
        if (!threads.includes(t.id as string)) threads.push(t.id as string);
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

export async function runSourcingLoop(input: SourcingLoopInput): Promise<SourcingLoopResult> {
  const now = input.now ?? new Date();
  const warnings: string[] = [];
  const ctxBase: Omit<CapabilityContext, "now"> = {
    db: input.db,
    tenantId: input.tenantId,
    deskId: input.deskId,
    threadIsPrivate: input.threadIsPrivate ?? false,
    linkedRefs: input.linkedRefs ?? null,
  };

  // ---- 1. PLAN (persisted first — the plan itself is citable, X12.2 step 1)
  let plan: RetrievalPlanT;
  let planModelId: string | null = input.planModelId ?? null;
  if (input.plan) {
    plan = input.plan;
  } else {
    try {
      const priorSummary = input.priorOutcomes.length
        ? input.priorOutcomes.map((o) => `[${o.kind} ${o.id.slice(0, 8)}] ${JSON.stringify(o.payload).slice(0, 200)}`).join("\n")
        : "(none)";
      const planned = await planRetrieval({
        message: input.userMessage,
        windowSummary: input.windowSummary,
        catalogText: catalogText(),
        priorOutcomesSummary: priorSummary,
        tenantId: input.tenantId,
      });
      plan = planned.plan;
      planModelId = planned.modelId;
    } catch (e) {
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
        clarify: null,
        degraded: { reason: `planner unavailable — answering from memory only (${reason})` },
        replanned: false,
        warnings: [`planner degraded: ${reason}`],
      };
    }
  }

  // plan-level validation: the taxonomy guides, the runner enforces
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
      clarify: plan.clarify,
      degraded: null,
      replanned: false,
      warnings,
    };
  }

  // ---- 2. validate + cap, then execute in parallel (one failure never kills the turn)
  type Prepared = { capability: string; args: Record<string, unknown>; why: string | null };
  const prepared: Prepared[] = [];
  const dropped: ExecutedCall[] = [];
  let engineRuns = 0;
  for (const call of plan.calls.slice(0, MAX_CAPABILITY_CALLS)) {
    const cap = getCapability(call.capability);
    if (!cap) {
      dropped.push({ capability: call.capability, args: call.args, status: "dropped", note: `unknown capability — not in the registry` });
      continue;
    }
    if (cap.class === "engine") {
      engineRuns++;
      if (engineRuns > MAX_ENGINE_RUNS) {
        dropped.push({ capability: call.capability, args: call.args, status: "dropped", note: `over the engine cap (${MAX_ENGINE_RUNS}) — the cheapest read answered instead` });
        continue;
      }
    }
    const parsed = cap.input.safeParse(call.args);
    if (!parsed.success) {
      dropped.push({ capability: call.capability, args: call.args, status: "dropped", note: `args rejected: ${parsed.error.issues[0]?.message ?? "invalid"}` });
      continue;
    }
    prepared.push({ capability: call.capability, args: call.args, why: call.why });
  }
  if (plan.calls.length > MAX_CAPABILITY_CALLS) {
    warnings.push(`plan had ${plan.calls.length} calls — capped at ${MAX_CAPABILITY_CALLS}`);
  }

  const executed = await Promise.all(prepared.map(async (p): Promise<ExecutedCall> => {
    const cap = getCapability(p.capability)!;
    const hash = argsHash(p.args);
    // reuse before running (engine class only; reads are cheap and fresh-checked)
    if (cap.class === "engine") {
      const reused = await findReusableOutcome(input.db, input.tenantId, input.threadId, p.capability, hash, cap.freshnessHours, input.linkedRefs ?? null, now);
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
      const result = await cap.handler(p.args, { ...ctxBase, now });
      const kind = outcomeKindFor(p.capability);
      let outcomeId: string | undefined;
      if (kind) {
        const outcome = await recordOutcome(input.db, {
          tenant_id: input.tenantId,
          thread_id: input.threadId,
          kind,
          payload: { capability: p.capability, args_hash: hash, args: p.args, why: p.why, result, model: planModelId },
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
  }));

  const results: ExecutedCall[] = [...executed, ...dropped];

  // ---- 3. context_pack (X12.8.1): every field with source + gaps, as ONE outcome
  const fields = results.map((r) => ({
    capability: r.capability,
    args_hash: argsHash(r.args),
    status: r.status,
    summary: r.result?.summary ?? r.note ?? null,
    gaps: r.result?.gaps ?? (r.note ? [r.note] : []),
    evidence_refs: r.result?.evidence_refs ?? [],
    outcome_id: r.outcomeId ?? null,
    sourced: r.status === "reused" ? "reused" : r.status === "ok" ? "sourced" : "absent",
  }));
  const allGaps = fields.flatMap((f) => f.gaps.map((g) => `${f.capability}: ${g}`));
  let contextPackOutcomeId: string | null = null;
  if (fields.length > 0) {
    const pack = await recordOutcome(input.db, {
      tenant_id: input.tenantId,
      thread_id: input.threadId,
      kind: "context_pack",
      payload: { fields, gaps: allGaps, ask_type: plan.ask_type, plan_outcome_id: planOutcome.id, prompts_version: COPILOT_PROMPTS_VERSION },
    });
    contextPackOutcomeId = pack.id;
  }

  // ---- 4. retrieved units for the reply window (real outcome ids — citable)
  const retrieved: RetrievedUnit[] = [];
  for (const r of results) {
    if (r.status !== "ok" && r.status !== "reused") continue;
    if (!r.result) continue;
    retrieved.push({
      id: r.outcomeId ?? contextPackOutcomeId ?? planOutcome.id,
      kind: r.capability,
      text: r.result.summary,
      weight: r.status === "reused" ? 0.5 : 1,
    });
  }

  // ---- 5. one re-plan, max (X12.2 step 3): a capability ERROR (not mere
  // emptiness) or a plan that produced nothing usable earns one revision
  const usable = results.filter((r) => (r.status === "ok" || r.status === "reused") && r.result);
  const errored = results.filter((r) => r.status === "error");
  let replanned = false;
  if (MAX_REPLANS > 0 && !input.plan && plan.calls.length > 0 && (errored.length > 0 || (usable.length === 0 && results.length > 0))) {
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
      if (revision.plan.calls.length > 0 && !revision.plan.clarify) {
        // the revision executes wholesale (input.plan set → the planner is not
        // called again, so the replan budget cannot recurse); identical engine
        // calls land on the reuse lookup, read re-runs are cheap by design
        const revised = await runSourcingLoop({ ...input, plan: revision.plan, planModelId: revision.modelId, now });
        // merge: the revision's results append (never replace) — the first
        // plan's outcomes stay persisted and citable
        results.push(...revised.results);
        retrieved.push(...revised.retrieved);
        if (revised.contextPackOutcomeId) contextPackOutcomeId = revised.contextPackOutcomeId;
        warnings.push(...revised.warnings);
      } else if (revision.plan.clarify) {
        return {
          planOutcomeId: planOutcome.id, plan, planModelId, results, contextPackOutcomeId, retrieved,
          clarify: revision.plan.clarify, degraded: null, replanned, warnings,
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
    clarify: null,
    degraded: null,
    replanned,
    warnings,
  };
}
