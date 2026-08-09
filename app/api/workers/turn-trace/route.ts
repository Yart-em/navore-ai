/**
 * POST /api/workers/turn-trace — THE AUDIT DOOR (Artem, 2026-08-09).
 *
 * "I want to see the actual produced data via each step — the prompt of the
 * planner, which exact endpoints were fired, which information was returned,
 * what we did with it, how the evaluator behaves, the prompt for the
 * evaluator — not summarized, the raw data."
 *
 * Telemetry deliberately stores model/latency/tokens and NEVER content, and
 * stage_outcomes hold plans and payloads but not the prompt texts — so
 * before this door existed the prompts were unobservable in production. This
 * route runs the REAL sourcing loop (the same runSourcingLoop chat runs —
 * planner, capability execution, the X43 reasoning seat, behaviour verdicts)
 * against a real thread, capturing at every seam:
 *
 *   trace.plan[]        — the planner's EXACT system+user prompt, the raw plan
 *   trace.executed[]    — every capability fired: args, status, summary, gaps,
 *                         FULL payload, persisted outcome id
 *   trace.reason_hops[] — the evaluator's EXACT prompt per pass + its raw
 *                         verdict JSON (count/coverage/plausibility)
 *   trace.behavior[]    — the per-vessel verdict batches: prompt + raw
 *
 * Everything the loop persists (stage_outcomes) persists exactly as in a chat
 * turn — the trace thread is a real, citable thread, kind "matching".
 *
 * Secret-gated: this exposes prompt content; it is the desk auditing its own
 * machine, not a public surface.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { secretEquals } from "@/lib/secret-compare";
import { runSourcingLoop } from "@/lib/copilot/runner";
import { makeReasonPort, produceBehaviorVerdicts } from "@/lib/copilot/reasoning-seat";
import { catalogText } from "@/lib/copilot/registry";

export const maxDuration = 300;

const Body = z.object({
  tenant_id: z.string().uuid(),
  message: z.string().min(4),
  cargo_order_id: z.string().uuid().optional(),
  /** 3+ = the dead-man's model (qwen) when the K3 backbone is degraded */
  planner_attempt: z.number().int().min(1).max(5).optional(),
});

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 5) }, { status: 400 });
  }
  const { tenant_id, message, cargo_order_id, planner_attempt } = parsed.data;
  const db = supabaseAdmin();

  // a REAL thread — the loop's persistence lands where chat's would
  const { data: thread, error: thErr } = await db
    .from("chat_threads")
    .insert({
      tenant_id, kind: "matching",
      title: `turn-trace: ${message.slice(0, 60)}`,
      linked_refs: cargo_order_id ? { cargo_order_id } : {},
    })
    .select("id")
    .single();
  if (thErr || !thread) return NextResponse.json({ error: `thread create: ${thErr?.message}` }, { status: 500 });

  const trace = {
    plan: [] as unknown[],
    reason_hops: [] as unknown[],
    behavior: [] as unknown[],
  };

  const result = await runSourcingLoop({
    db, tenantId: tenant_id, threadId: thread.id as string, deskId: null,
    userMessage: message,
    windowSummary: "(turn-trace audit run — no assembled chat window; the loop runs headless so every step's raw data can be captured)",
    priorOutcomes: [],
    linkedRefs: cargo_order_id ? { cargo_order_id } : null,
    plannerTimeoutMs: 240_000,
    ...(planner_attempt != null ? { plannerAttempt: planner_attempt } : {}),
    onPlan: (e) => trace.plan.push(e),
    reasonPort: makeReasonPort({
      catalogText: catalogText(),
      onTrace: (e) => trace.reason_hops.push(e),
    }),
    behaviorPort: (a) => produceBehaviorVerdicts({ ...a, onTrace: (e) => trace.behavior.push(e) }),
  });

  return NextResponse.json({
    thread_id: thread.id,
    // the raw capture, in execution order
    trace,
    // every capability the loop fired, with its FULL result payload — this is
    // "which endpoints were fired and what came back", uncompacted
    executed: result.results.map((r) => ({
      capability: r.capability, args: r.args, status: r.status,
      note: r.note ?? null, outcome_id: r.outcomeId ?? null,
      summary: r.result?.summary ?? null, gaps: r.result?.gaps ?? [],
      payload: r.result?.payload ?? null,
    })),
    reasoning: result.reasoning ?? null,
    plan_outcome_id: result.planOutcomeId,
    context_pack_outcome_id: result.contextPackOutcomeId,
    outcome_ids: result.outcomeIds,
    clarify: result.clarify,
    warnings: result.warnings,
    planner_usage: result.plannerUsage ?? null,
  });
}
