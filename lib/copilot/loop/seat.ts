/**
 * X51.1/51.3/51.4 — THE REASONING SEAT'S PLANNER TURN.
 *
 * `engine.ts` is the mechanics; this is the model. It receives the FULL
 * accumulated context — the goal, every step's narration in order, and every
 * instrument outcome with its ACTUAL payload — and returns one decision:
 * call, park, compose, clarify or stop, with a required narration line.
 *
 * The context problem is already solved and is NOT re-solved here (X43): full
 * payloads live in `stage_outcomes`, digests ride the window, and the seat
 * re-reads detail via `board_read`. A 19k-hull sweep never rides the context;
 * what rides it is the shape of the sweep, its counts, and its coverage.
 *
 * What the seat may NOT do is enforced elsewhere, on purpose: the gates run
 * inside the instruments (X43.2.3), so a prompt cannot skip one. The seat's
 * freedom is WHICH instruments and WHERE — never whether the gates run.
 */
import { MODELS } from "@/lib/openrouter";
import { chatJsonBackbone } from "@/lib/llm/backbone";
import { brokerFrame, goalLine } from "@/lib/copilot/reasoning-loop";
import { compactPayload } from "@/lib/copilot/reasoning-seat";
import { catalogText } from "@/lib/copilot/registry";
import { patternLibraryText, LOOP_PATTERNS_VERSION } from "@/lib/copilot/loop/patterns";
import { budgetLine } from "@/lib/copilot/loop/budget";
import { LOOP_TURN_SCHEMA, type LoopTurn } from "@/lib/copilot/loop/types";
import type { LoopPlanInput } from "@/lib/copilot/loop/engine";

/** X18.3 — the reasoning tier, separable from the planner without a redesign. */
export const MODEL_LOOP_SEAT = process.env.MODEL_INVESTIGATOR ?? MODELS.backbone;

/** How many narration lines ride the window before the tail is summarised. */
const NARRATION_TAIL = 40;

export function loopSystemPrompt(seat: "shipowner" | "charterer", goal: string): string {
  return (
    `${brokerFrame(seat)}\n\n${goalLine(goal)}\n\n` +
    "You are the reasoning seat of a shipbroking desk, running a resolution as a LOOP: you plan, you commission " +
    "instruments, you see every outcome and error with the full context of everything before it, and you decide " +
    "again. Your plan is a HYPOTHESIS, not a contract — if an outcome contradicts it, re-geometry the search rather " +
    "than finishing a plan that no longer fits.\n\n" +
    "THE DESK'S QUESTION IS ALWAYS THE SAME: which vessels can REALLY do this job, at what freight, reachable " +
    "through which contact. Everything you commission serves that.\n\n" +
    "RULES THAT ARE NOT NEGOTIABLE:\n" +
    "  · You never compute a number. Freight, TCE, distance, ETA and intake come from the engines — request them.\n" +
    "  · You never add a candidate by assertion. A hull enters the board only through an instrument.\n" +
    "  · You never skip a gate. The risk gate, the sea-routed feasibility gate and the outreach guardrails run " +
    "INSIDE the instruments; you choose which instruments and where, never whether the gates apply.\n" +
    "  · Absence of a fix is not evidence of absence. An unswept arc is unlooked-at, not empty.\n" +
    "  · A board an order of magnitude under the basin's base rate is an INSTRUMENT FAILURE, not a thin market — " +
    "suspect sweep coverage, the statics answer rate, and the band's arithmetic, in that order.\n\n" +
    `THE CANDIDATE-GEOMETRY PATTERNS (${LOOP_PATTERNS_VERSION}) — name the one you are working, and say so in ` +
    "`pattern`. They compose, and you may state a geometry the library does not name if you justify it:\n\n" +
    `${patternLibraryText()}\n\n` +
    "SLOW WORK DOES NOT BLOCK. If an instrument you commissioned takes minutes or hours (a history walk, an " +
    "enrichment batch, a sweep that self-chains), answer `park` with a wake condition — a timer " +
    "(`wake_after_minutes`) or an event (`wake_event`, e.g. the worker whose completion you are waiting on). You " +
    "re-enter with this same context when it lands. Parking is correct behaviour; skipping the wait is not.\n\n" +
    "EVERY TURN CARRIES A `narration`: ONE broker-grade line for the desk's run feed — what you just learned and " +
    "what you are doing about it (\"swept the Marmara circle: 214 hulls, 31 in band\", \"re-running statics on 12 " +
    "unsized — vendor 429s cleared\", \"parking 40 min for the history walk\"). Not a rule id, not a status word. " +
    "Re-runs and errors narrate too.\n\n" +
    `THE INSTRUMENTS YOU MAY COMMISSION, WITH THEIR PRICES:\n${catalogText()}`
  );
}

export function loopUserPrompt(input: LoopPlanInput): string {
  const lines: string[] = [
    goalLine(input.goal),
    "",
    `This is loop step ${input.step_n}. Working pattern: ${input.pattern ?? "not yet chosen — choose one and say why"}.`,
    budgetLine(input.budgets, input.spent, input.now),
    "",
  ];

  if (input.wokeFrom) {
    lines.push(
      `YOU HAVE JUST WOKEN. You parked for: ${input.wokeFrom}`,
      "Check whether what you waited for actually landed before assuming it did — a wake is a timer or an event, not a result.",
      "",
    );
  }

  const tail = input.narrations.slice(-NARRATION_TAIL);
  if (input.narrations.length > tail.length) {
    lines.push(`The run so far (${input.narrations.length} steps; the first ${input.narrations.length - tail.length} are elided — read the outcomes below for detail):`);
  } else {
    lines.push("The run so far, in your own words:");
  }
  lines.push(...tail.map((n, i) => `  ${input.narrations.length - tail.length + i + 1}. ${n}`), "");

  if (input.outcomes.length === 0) {
    lines.push("NOTHING HAS BEEN COMMISSIONED YET. This is the first step: choose the geometry and the cheapest instrument that tests it.");
  } else {
    lines.push("Every instrument outcome so far, with its ACTUAL result:", "");
    for (const o of input.outcomes) {
      lines.push(`### step ${o.step_n} · ${o.capability}  [outcome_id: ${o.outcome_id}]`);
      lines.push(`args: ${JSON.stringify(o.args)}`);
      if (o.error) lines.push(`FAILED: ${o.error}`);
      lines.push(`summary: ${o.summary}`);
      lines.push(`payload: ${compactPayload(o.payload)}`);
      lines.push("");
    }
  }

  lines.push(
    "DECIDE THE NEXT STEP.",
    "  `call`    — commission instruments (repeat one with different args if that is what the evidence asks for;",
    "              same-instrument rework is considered BEFORE substitution). Name each with why and est_price.",
    "  `park`    — something you commissioned is still running, or the next answer is hours away. Give the wake",
    "              condition and keep the run alive.",
    "  `compose` — the board answers the desk's question. Judge sufficiency in THREE dimensions first: COUNT (enough",
    "              workable hulls in the NORMAL cohort), COVERAGE (every laycan window served — an unserved window is",
    "              a geographic-expansion trigger, never 're-poll later'), PLAUSIBILITY (believable against the",
    "              basin's own base rate — call `market_density` if you do not hold one).",
    "  `clarify` — one question, only when the answer genuinely flips the search.",
    "  `stop`    — nothing further is worth commissioning; say what the shortfall is.",
    "",
    "A claim of `compose` while a sufficiency dimension fails is overridden by the engine, so do not make it.",
  );
  return lines.join("\n");
}

/** The production planner port — what `runLoop` calls each step. */
export function makeLoopPlanPort(opts?: {
  onUsage?: (t: number) => void;
  onTrace?: (e: { step_n: number; system: string; user: string; raw: unknown; tokens: number }) => void;
}) {
  return async (input: LoopPlanInput): Promise<{ turn: LoopTurn; tokens: number }> => {
    const system = loopSystemPrompt(input.seat, input.goal);
    const user = loopUserPrompt(input);
    const r = await chatJsonBackbone<LoopTurn>({
      model: MODEL_LOOP_SEAT,
      system,
      user,
      jsonSchema: LOOP_TURN_SCHEMA as unknown as { name: string; schema: Record<string, unknown> },
      reasoning: { effort: "medium" },
    });
    const tokens = r.usage?.total_tokens ?? 0;
    opts?.onUsage?.(tokens);
    opts?.onTrace?.({ step_n: input.step_n, system, user, raw: r.data, tokens });
    return { turn: r.data, tokens };
  };
}
