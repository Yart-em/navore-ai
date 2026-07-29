import { z } from "zod";
import { chatJson, type ModelUsage, MODELS } from "@/lib/openrouter";
import { ASK_TYPES, MAX_CAPABILITY_CALLS, MAX_ENGINE_RUNS, MAX_REPLANS } from "@/lib/copilot/plans";
import { P_PLAN, COPILOT_PROMPTS_VERSION } from "@/lib/copilot/prompts";

/**
 * X12.2 step 1 — the PLAN. The copilot model receives the assembled window,
 * the ask-type taxonomy and the capability catalog, and returns a
 * schema-forced retrieval_plan: ask type, typed capability calls, declared
 * inferences, and what it decided NOT to fetch. The plan is persisted as a
 * stage outcome before anything runs — the plan itself is citable and
 * auditable (degrade.ts already renders that kind).
 *
 * The planner proposes; the runner disposes. This module never executes a
 * capability and never trusts plan content: every call is re-validated
 * against the registry's own zod schema at execute time.
 */

/** Model decision (Artem, X12/X15): the PLANNER is Kimi K3, protected — the
 *  hardest job in the system and the live-canary baseline. MODEL_PLANNER
 *  overrides; MODEL_COPILOT is composer-only now (reply.ts's GLM 5.2). */
export const PLANNER_MODEL = process.env.MODEL_PLANNER ?? MODELS.backbone;

/** D1 provider pinning: the plan must come from the same upstream every
 *  time — a silent reroute between identical asks is a drift the canary
 *  exists to catch, and pinning makes the drift loud instead. If the slug is
 *  ever wrong, the call fails LOUDLY (never misroutes silently), and the env
 *  override moves it without a deploy. */
export const COPILOT_PROVIDER: Record<string, unknown> = {
  order: [process.env.COPILOT_PROVIDER_ORDER ?? "moonshotai"],
  allow_fallbacks: false,
};

export const RetrievalPlan = z.object({
  ask_type: z.enum(ASK_TYPES),
  /** typed calls; each args object is validated again per-capability at execute */
  calls: z.array(z.object({
    capability: z.string(),
    args: z.record(z.string(), z.unknown()).default({}),
    why: z.string().nullable().default(null),
  })).max(MAX_CAPABILITY_CALLS * 2), // schema ceiling; the runner enforces the real cap
  /** every inference the plan depends on, declared ("coaster → ≤12k DWT") */
  inferences: z.array(z.string()).default([]),
  /** what the planner decided NOT to fetch, and implicitly why (the doctrine
   *  is: fetch what the ask needs, not what exists) */
  not_fetching: z.array(z.string()).default([]),
  /** exactly one clarifying question, XOR calls — never both, never more */
  clarify: z.string().nullable().default(null),
  /** the nearest-template stretch note when the ask doesn't map cleanly */
  stretch: z.string().nullable().default(null),
});
export type RetrievalPlanT = z.infer<typeof RetrievalPlan>;

const RETRIEVAL_PLAN_JSON_SCHEMA = {
  name: "retrieval_plan",
  schema: {
    type: "object",
    properties: {
      ask_type: { type: "string", enum: [...ASK_TYPES] },
      calls: {
        type: "array",
        items: {
          type: "object",
          properties: {
            capability: { type: "string" },
            args: { type: "object" },
            why: { type: ["string", "null"] },
          },
          required: ["capability", "args", "why"],
          additionalProperties: false,
        },
      },
      inferences: { type: "array", items: { type: "string" } },
      not_fetching: { type: "array", items: { type: "string" } },
      clarify: { type: ["string", "null"], description: "exactly one question, XOR calls — never both" },
      stretch: { type: ["string", "null"] },
    },
    required: ["ask_type", "calls", "inferences", "not_fetching", "clarify", "stretch"],
    additionalProperties: false,
  },
};

export class PlannerError extends Error {
  /** tokens the failed call burned — the task ledger counts them anyway (X21.7) */
  usage?: import("@/lib/openrouter").ModelUsage | null;
}

export interface PlanInput {
  /** the desk's ask, verbatim */
  message: string;
  /** the assembled window summary (thread state + memory digest, pre-rendered) */
  windowSummary: string;
  /** the capability catalog as planner-facing text (names + descriptions) */
  catalogText: string;
  /** prior stage outcomes on this thread, summarized — reuse before fetching */
  priorOutcomesSummary: string;
  tenantId?: string;
}

/**
 * One planner call. Throws PlannerError on any failure — the runner maps
 * that to the memory-only degrade (labeled, never silent). One re-plan max
 * is enforced by the RUNNER calling this at most MAX_REPLANS+1 times.
 */
export async function planRetrieval(input: PlanInput): Promise<{ plan: RetrievalPlanT; modelId: string; usage: ModelUsage | null }> {
  const system =
    P_PLAN +
    "\n\nAsk types and their capability templates:\n" + input.catalogText +
    "\n\nReturn a retrieval_plan. Rules: calls only from the catalog, args matching each capability's documented shape; " +
    "every inference declared in inferences; not_fetching lists what you deliberately skip; " +
    "if the ask is ambiguous beyond what a plan can absorb, set clarify to ONE question and leave calls empty; " +
    "a recall ask (thread_recall) or a capability_question needs NO calls. " +
    `Never more than ${MAX_CAPABILITY_CALLS} calls or ${MAX_ENGINE_RUNS} engine runs; at most ${MAX_REPLANS} re-plan happens after you — spend it well.`;
  const user =
    `Prior stage outcomes on this thread (reuse before fetching):\n${input.priorOutcomesSummary}\n\n` +
    `Window:\n${input.windowSummary}\n\nAsk: ${input.message}`;

  try {
    const raw = await chatJson<unknown>({
      model: PLANNER_MODEL,
      provider: COPILOT_PROVIDER,
      system,
      user,
      jsonSchema: RETRIEVAL_PLAN_JSON_SCHEMA,
      // 90s, not the 25s default: the 404 ladder's temperature-drop round trip
      // spends from the same deadline, and a structured plan over the full
      // catalog + window needs the rest. Far under the route's 300s ceiling
      // with room for capabilities and the reply (production timeout proof).
      timeoutMs: 90_000,
      trace: { feature: "copilot-plan", tenantId: input.tenantId },
    });
    const parsed = RetrievalPlan.safeParse(raw.data);
    if (!parsed.success) throw new PlannerError(`plan schema rejection: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    const plan = parsed.data;
    // the XOR, softened: the QUESTION wins. A model that sets both gets its
    // calls dropped (named in stretch) rather than the whole turn degrading
    // to memory-only on precisely the ambiguous asks clarify exists for.
    if (plan.clarify && plan.calls.length > 0) {
      plan.calls = [];
      plan.stretch = `${plan.stretch ?? ""} [model violated clarify-XOR: calls dropped — the question wins]`.trim();
    }
    return { plan, modelId: raw.modelId, usage: raw.usage ?? null };
  } catch (e) {
    if (e instanceof PlannerError) throw e;
    const wrapped = new PlannerError((e as Error).message);
    wrapped.usage = (e as Error & { usage?: import("@/lib/openrouter").ModelUsage | null }).usage ?? null;
    throw wrapped;
  }
}

export { MAX_REPLANS, COPILOT_PROMPTS_VERSION };
