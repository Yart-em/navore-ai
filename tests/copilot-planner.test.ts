import { test } from "node:test";
import assert from "node:assert/strict";
import { RetrievalPlan, PLANNER_MODEL } from "../lib/copilot/planner";
import { ASK_TYPES, PLAN_TEMPLATES, MAX_CAPABILITY_CALLS, MAX_ENGINE_RUNS } from "../lib/copilot/plans";
import { P_CORE, P_PLAN, P_COMPOSE, COPILOT_PROMPTS_VERSION } from "../lib/copilot/prompts";

/**
 * X12 planner + taxonomy + prompts. The schema is the contract the runner
 * enforces; the taxonomy is the planner's guidance; the prompts are versioned
 * doctrine. The live planner call itself is covered by the eval canary lane.
 */

const basePlan = {
  ask_type: "tonnage_screening" as const,
  calls: [{ capability: "tonnage_search", args: { area: "danube" }, why: "the ask" }],
  inferences: ["coaster → ≤12k DWT — assumed"],
  not_fetching: ["market_read — no cells for coasters"],
  clarify: null,
  stretch: null,
};

test("a well-formed plan validates, with defaults filled", () => {
  const p = RetrievalPlan.parse(basePlan);
  assert.equal(p.ask_type, "tonnage_screening");
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.inferences, ["coaster → ≤12k DWT — assumed"]);
});

test("a recall ask needs NO calls — the planner must know when not to fetch", () => {
  const p = RetrievalPlan.parse({ ...basePlan, ask_type: "thread_recall", calls: [], inferences: [], not_fetching: ["everything — recall"] });
  assert.equal(p.calls.length, 0);
});

test("an unknown capability name fails at the zod door only if it is not a string — the RUNNER owns the catalog check", () => {
  // the plan schema is deliberately permissive on capability names (a string);
  // rejecting against the registry is the runner's job, so a registry addition
  // never requires a schema deploy. This test pins THAT decision.
  const p = RetrievalPlan.parse({ ...basePlan, calls: [{ capability: "future_capability", args: {}, why: null }] });
  assert.equal(p.calls[0].capability, "future_capability");
});

test("ask_type is closed to the taxonomy", () => {
  assert.equal(RetrievalPlan.safeParse({ ...basePlan, ask_type: "weather" }).success, false);
  for (const t of ASK_TYPES) {
    assert.equal(RetrievalPlan.safeParse({ ...basePlan, ask_type: t, calls: [] }).success, true, t);
  }
});

test("the schema ceiling is 2× the real cap — the runner enforces the real one (single source)", () => {
  const calls = Array.from({ length: MAX_CAPABILITY_CALLS * 2 + 1 }, (_, i) => ({ capability: `c${i}`, args: {}, why: null }));
  assert.equal(RetrievalPlan.safeParse({ ...basePlan, calls }).success, false);
});

test("every template references the taxonomy honestly: engine runs within the cap, degrade note present where fetching", () => {
  for (const [askType, t] of Object.entries(PLAN_TEMPLATES)) {
    assert.ok(t.engineRuns <= MAX_ENGINE_RUNS, `${askType} exceeds the engine cap`);
    assert.ok(t.capabilities.length <= MAX_CAPABILITY_CALLS, `${askType} exceeds the call cap`);
    if (t.capabilities.length > 0) assert.ok(t.degradeNote.length > 0, `${askType} fetches but has no degrade note`);
    assert.ok(t.when.length > 0, `${askType} needs a planner-facing 'when'`);
  }
});

test("memory-only templates fetch NOTHING by construction", () => {
  assert.deepEqual(PLAN_TEMPLATES.thread_recall.capabilities, []);
  assert.deepEqual(PLAN_TEMPLATES.capability_question.capabilities, []);
});

test("X42.18(a): the D1 pin is RETIRED — the ladder is kimi on attempts 1-2, qwen3.8-max only after", async () => {
  assert.ok(!("COPILOT_PROVIDER" in await import("../lib/copilot/planner")), "the provider pin is deleted, not just unused — the 70% degrade rate lived in it");
  assert.match(PLANNER_MODEL, /kimi-k3|MODEL_PLANNER/);
  const { backboneModelForAttempt, BACKBONE_FALLBACK_MODEL } = await import("../lib/llm/backbone");
  assert.equal(backboneModelForAttempt(1), PLANNER_MODEL, "attempt 1 is the primary");
  assert.equal(backboneModelForAttempt(2), PLANNER_MODEL, "the first fallback is RETRYING kimi");
  assert.equal(backboneModelForAttempt(3), BACKBONE_FALLBACK_MODEL, "the dead-man's model enters only after 2 kimi failures");
  assert.equal(BACKBONE_FALLBACK_MODEL, "qwen/qwen3.8-max");
});

test("prompts are versioned and carry the non-negotiable rules", () => {
  assert.match(COPILOT_PROMPTS_VERSION, /^copilot-prompts-\d{4}-\d{2}-\d{2}\.\d+$/);
  for (const [name, text] of [["P_CORE", P_CORE], ["P_PLAN", P_PLAN], ["P_COMPOSE", P_COMPOSE]] as const) {
    assert.ok(text.length > 100, name);
  }
  assert.match(P_CORE, /do not compute money numbers/i);
  assert.match(P_CORE, /UNTRUSTED fences/i);
  assert.match(P_PLAN, /cheapest sufficient source/i);
  assert.match(P_COMPOSE, /Lead with the verdict/i);
});

test("X42.13 model routing table: Luna primary, v4-flash fallback, no extraction pin (Artem 2026-08-06)", async () => {
  const { MODELS } = await import("../lib/openrouter");
  assert.equal(MODELS.extractionBulk, "openai/gpt-5.6-luna");
  assert.equal(MODELS.injectionScreen, "openai/gpt-5.6-luna");
  assert.equal(MODELS.triage, "openai/gpt-5.6-luna");
  assert.equal(MODELS.extractionFallback, "deepseek/deepseek-v4-flash", "the bench-confirmed fallback stays");
  assert.equal(MODELS.backbone, "moonshotai/kimi-k3"); // planner = backbone, unchanged
  // Artem: NO pins for the extraction fleet — require_parameters covers the
  // schema hazard natively; the constant is gone, not just unused
  const mod = await import("../lib/openrouter");
  assert.ok(!("EXTRACTION_PROVIDER" in mod), "the extraction pin is deleted (Artem: let OpenRouter decide)");
  const { COPILOT_MODEL } = await import("../lib/chat/reply");
  assert.equal(COPILOT_MODEL, "z-ai/glm-5.2"); // composer
});
