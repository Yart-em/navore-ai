import { test } from "node:test";
import assert from "node:assert/strict";
import { RetrievalPlan, COPILOT_PROVIDER, COPILOT_MODEL } from "../lib/copilot/planner";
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

test("the D1 pin: provider order + no fallbacks; the copilot model resolves to the K3 slug by default", () => {
  assert.equal(COPILOT_PROVIDER.allow_fallbacks, false);
  assert.ok(Array.isArray(COPILOT_PROVIDER.order));
  assert.match(COPILOT_MODEL, /kimi-k3|MODEL_COPILOT/);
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
