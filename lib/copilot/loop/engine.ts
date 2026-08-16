/**
 * X51.1 — CLOSE THE LOOP.
 *
 * What existed: the X42.18a chained turn executed a PRE-MADE plan with ONE
 * revision hop. The planner planned blind, once, and the only mid-turn return
 * of control was mechanical. The X43.3 reasoning seat improved on that — it
 * saw real payloads and could commission more calls — but it still ran as an
 * OVERLAY after a plan's calls had all drained: a batch-level judge, not a
 * step-level decider.
 *
 * Here the planner re-enters after EVERY outcome with the accumulated
 * transcript and decides the next action: repeat with different args, add
 * calls, advance, park, or compose. The plan is a hypothesis, not a contract.
 *
 * Three properties this module owns, and the reason it is pure mechanics over
 * injected ports (so all three are testable without a live model):
 *
 *   1. BUDGET-BOUNDED, NOT STEP-BOUNDED (budget.ts). A ceiling parks the run
 *      visibly for desk approval; it never fails it and never stops silently.
 *   2. RESUMABLE. Every step persists BEFORE the next one starts, so a death
 *      at any point loses one step, not a run. The hop deadline returns
 *      control to the worker, which re-fires with a fresh platform ceiling —
 *      the loop's own state lives in the database, never in a hop body.
 *   3. NARRATED (X51.4). Every step emits one line, re-runs and errors
 *      included. A step that cannot narrate is refused a default: the engine
 *      writes the honest fallback line rather than letting the surface go
 *      quiet.
 *
 * The seat never computes a number (X43.6). It reads instrument output,
 * judges, and names what to fetch next.
 */
import { plausible as x44Plausible } from "@/lib/copilot/reasoning-loop";
import { budgetCheck, budgetLine, vendorCallEstimate, type BudgetVerdict } from "@/lib/copilot/loop/budget";
import type {
  LoopBudgets, LoopCall, LoopOutcome, LoopSpent, LoopStepKind, LoopTurn, Seat,
} from "@/lib/copilot/loop/types";

export interface LoopPlanInput {
  seat: Seat;
  goal: string;
  pattern: string | null;
  /** every outcome so far, payloads included — the accumulated context */
  outcomes: LoopOutcome[];
  /** every narration line so far, in order — the loop's own memory of itself */
  narrations: string[];
  step_n: number;
  budgets: LoopBudgets;
  spent: LoopSpent;
  now: Date;
  /** X51.6 THE ORDER block — the row itself, so the seat computes its timing
   *  from the order's own dates rather than from a threshold in the prompt.
   *  Null before registration, which is itself the instruction to register. */
  order?: Record<string, unknown> | null;
  /** set on the first turn after a wake — "you parked for X, it has landed" */
  wokeFrom?: string | null;
}

export interface LoopState {
  loop_id: string;
  seat: Seat;
  goal: string;
  pattern: string | null;
  step_n: number;
  budgets: LoopBudgets;
  spent: LoopSpent;
  deadline_at: string;
  outcomes: LoopOutcome[];
  narrations: string[];
  /** the order row, re-read per hop (registration mid-run fills it) */
  order?: Record<string, unknown> | null;
  wokeFrom?: string | null;
}

export interface PersistedStep {
  step_n: number;
  kind: LoopStepKind;
  action?: string | null;
  capability?: string | null;
  args?: Record<string, unknown>;
  outcome_id?: string | null;
  narration: string;
  payload?: Record<string, unknown>;
  tokens?: number;
  vendor_calls?: number;
  error?: string | null;
}

export interface LoopEnginePorts {
  /** the planner turn — the reasoning seat, with the FULL accumulated context */
  plan: (input: LoopPlanInput) => Promise<{ turn: LoopTurn; tokens: number }>;
  /** the instruments — the SAME validated runner path every other call takes */
  execute: (calls: LoopCall[], stepN: number) => Promise<LoopOutcome[]>;
  /** persist one step; a persist that throws stops the loop (the transcript IS the state) */
  persist: (step: PersistedStep) => Promise<void>;
  /** X51.4 — stream the line to the desk (never throws the loop) */
  narrate?: (line: string, kind: LoopStepKind, stepN?: number) => Promise<void>;
  /** the final deliverable — deterministic assembly, no model judgment */
  compose?: (state: LoopState) => Promise<{ narration: string; payload: Record<string, unknown> }>;
  now?: () => Date;
  /** return control to the worker when the platform ceiling nears */
  hopDeadlineAt?: number;
}

export type LoopExit =
  | "composed"      // the board was assembled — the run's purpose
  | "parked"        // waiting on a timer or an event (X51.2)
  | "budget_parked" // a ceiling was reached — parked for desk approval
  | "clarify"       // one question back to the desk
  | "stopped"       // the planner judged there is nothing further worth doing
  | "hop"           // the platform ceiling neared — the worker re-fires
  | "failed";

export interface LoopRunResult {
  exit: LoopExit;
  exitNote: string;
  /** set when exit === 'parked' */
  wake: { after_minutes?: number; event?: string; ref?: string; why: string } | null;
  state: LoopState;
  steps: PersistedStep[];
}

/** How close to the platform ceiling we stop starting new work. */
export const HOP_SAFETY_MS = 45_000;

/**
 * X44.9 applied to the loop: a turn that says "compose" while a sufficiency
 * dimension fails is OVERRIDDEN. Count/coverage/plausibility are the three
 * separate tests, and every truncation bug this codebase has produced looked
 * exactly like a thin market.
 */
export function normalizeTurn(turn: LoopTurn): { turn: LoopTurn; override: string | null } {
  const s = turn.sufficiency;
  if (turn.action !== "compose" || !s) return { turn, override: null };
  const plaus = x44Plausible({
    plausibility_assessment: s.plausibility
      ? { prior: s.plausibility.prior, held: s.plausibility.held, ok: s.plausibility.ok, ...(s.plausibility.suspect_instrument ? { suspect_instrument: s.plausibility.suspect_instrument } : {}) }
      : undefined,
  });
  const twoD = (s.count?.ok ?? true) && (s.coverage?.ok ?? true);
  if (plaus && twoD) return { turn, override: null };

  const failing = [
    ...(s.count && !s.count.ok ? [`count (${s.count.held} of ${s.count.target})`] : []),
    ...(s.coverage && !s.coverage.ok ? [`coverage (unserved: ${s.coverage.unserved.join(", ") || "unnamed"})`] : []),
    ...(!plaus && s.plausibility ? [`plausibility (${s.plausibility.held} against a prior of ${s.plausibility.prior}${s.plausibility.suspect_instrument ? `, suspect ${s.plausibility.suspect_instrument}` : ""})`] : []),
  ].join("; ");

  // With calls named, the override sends the loop back to work. With none
  // named, the board ships WITH THE SHORTFALL STATED — looping on itself
  // would burn the budget without adding a hull.
  if ((turn.calls ?? []).length > 0) {
    return {
      turn: { ...turn, action: "call" },
      override:
        `the turn claimed the board complete while ${failing} still fails — sufficiency is three-dimensional (X14.1b/X44.9) ` +
        `and the claim is overridden, not accepted; the calls it named run instead`,
    };
  }
  return {
    turn,
    override:
      `the turn composes with ${failing} still failing and named no further call — the board ships with the shortfall ` +
      `stated rather than looping on itself. ${!plaus ? "SUSPECT THE INSTRUMENTS, NOT THE MARKET." : ""}`.trim(),
  };
}

/** A turn with no narration is given the honest one rather than going quiet. */
export function narrationOf(turn: LoopTurn, stepN: number): string {
  const line = (turn.narration ?? "").trim();
  if (line) return line;
  return `step ${stepN}: ${turn.action}${turn.pattern ? ` (${turn.pattern})` : ""} — the seat returned no narration line; this is the engine's stand-in (X51.4)`;
}

/**
 * Run the loop until it terminates, parks, or the hop deadline nears.
 *
 * The caller (the loop-run worker) re-invokes with the SAME loop_id and the
 * state re-read from the database; nothing about the run lives in memory
 * across hops.
 */
export async function runLoop(state: LoopState, ports: LoopEnginePorts): Promise<LoopRunResult> {
  const now = ports.now ?? (() => new Date());
  const steps: PersistedStep[] = [];
  const cur: LoopState = {
    ...state,
    outcomes: [...state.outcomes],
    narrations: [...state.narrations],
  };

  const emit = async (step: PersistedStep): Promise<void> => {
    await ports.persist(step);
    steps.push(step);
    cur.narrations.push(step.narration);
    if (ports.narrate) {
      // the feed is a SURFACE: losing it costs visibility, never the run
      await ports.narrate(step.narration, step.kind, step.step_n).catch(() => undefined);
    }
  };

  const parkForBudget = async (v: BudgetVerdict): Promise<LoopRunResult> => {
    cur.step_n++;
    await emit({
      step_n: cur.step_n, kind: "budget", action: "park",
      narration: `parked at the ${v.kind} ceiling — ${v.note}`,
      payload: { budget_kind: v.kind, budgets: cur.budgets, spent: cur.spent },
    });
    return {
      exit: v.kind === "runaway" ? "failed" : "budget_parked",
      exitNote: v.note,
      wake: v.kind === "runaway" ? null : { event: "desk_raise", ref: cur.loop_id, why: v.note },
      state: cur, steps,
    };
  };

  for (;;) {
    // ── the ceilings, checked BEFORE the turn that would spend past them ──
    const pre = budgetCheck({
      budgets: cur.budgets, spent: cur.spent, now: now(),
      deadline_at: cur.deadline_at, step_n: cur.step_n,
    });
    if (!pre.ok) return parkForBudget(pre);

    // ── the hop ceiling: return control, do not start work we cannot finish ──
    if (ports.hopDeadlineAt != null && now().getTime() > ports.hopDeadlineAt - HOP_SAFETY_MS) {
      return {
        exit: "hop",
        exitNote: `the platform hop ceiling neared at step ${cur.step_n} — the worker re-fires with a fresh ceiling; every step so far is persisted`,
        wake: null, state: cur, steps,
      };
    }

    // ── PLAN: the seat re-enters with everything, every time ──
    cur.step_n++;
    let turn: LoopTurn;
    let tokens = 0;
    try {
      const planned = await ports.plan({
        seat: cur.seat, goal: cur.goal, pattern: cur.pattern,
        outcomes: cur.outcomes, narrations: cur.narrations,
        step_n: cur.step_n, budgets: cur.budgets, spent: cur.spent, now: now(),
        order: cur.order ?? null,
        wokeFrom: cur.wokeFrom ?? null,
      });
      turn = planned.turn;
      tokens = planned.tokens;
    } catch (e) {
      const detail = (e as Error).message.slice(0, 300);
      await emit({
        step_n: cur.step_n, kind: "error", action: "plan",
        narration: `the planner turn failed (${detail}) — the loop stops here with everything gathered so far persisted and citable`,
        error: detail,
      });
      return {
        exit: "failed",
        exitNote: `planner turn failed at step ${cur.step_n}: ${detail}`,
        wake: null, state: cur, steps,
      };
    }
    cur.spent = { ...cur.spent, tokens: cur.spent.tokens + tokens };
    cur.wokeFrom = null; // the wake is announced once, on the turn after it

    const { turn: normalized, override } = normalizeTurn(turn);
    if (normalized.pattern) cur.pattern = normalized.pattern;
    const planNarration = narrationOf(normalized, cur.step_n);
    await emit({
      step_n: cur.step_n, kind: "plan", action: normalized.action,
      narration: override ? `${planNarration} · [override] ${override}` : planNarration,
      payload: {
        reasoning: normalized.reasoning, pattern: cur.pattern,
        ...(normalized.sufficiency ? { sufficiency: normalized.sufficiency } : {}),
        ...(normalized.calls ? { calls: normalized.calls } : {}),
        ...(override ? { override } : {}),
      },
      tokens,
    });

    switch (normalized.action) {
      /* ── CALL: execute, then RETURN TO THE PLANNER with the outcomes ── */
      case "call": {
        const calls = normalized.calls ?? [];
        if (calls.length === 0) {
          // an action the turn could not fill is not a reason to loop
          const note = "the turn chose to call but named no instrument — composing from what is held rather than turning on itself";
          cur.step_n++;
          await emit({ step_n: cur.step_n, kind: "compose", action: "compose", narration: note });
          return finishCompose(cur, ports, steps, emit, note);
        }
        const spendCheck = budgetCheck({
          budgets: cur.budgets, spent: cur.spent, now: now(),
          deadline_at: cur.deadline_at, step_n: cur.step_n, planned: calls,
        });
        if (!spendCheck.ok) return parkForBudget(spendCheck);

        const estimate = calls.reduce((s, c) => s + vendorCallEstimate(c), 0);
        let fresh: LoopOutcome[];
        try {
          fresh = await ports.execute(calls, cur.step_n);
        } catch (e) {
          // an executor that throws wholesale is an infrastructure failure —
          // it is narrated as a step and handed BACK to the planner, which may
          // route around it. The loop does not die on one bad instrument.
          const detail = (e as Error).message.slice(0, 300);
          cur.step_n++;
          const failedCaps = calls.map((c) => c.capability).join("+");
          await emit({
            step_n: cur.step_n, kind: "error", action: "call",
            // the capability rides the row so the failure survives a resume:
            // an error step without one is filtered out of the rebuilt
            // transcript, and the seat would re-commission what just failed
            capability: failedCaps,
            narration: `the instrument batch failed (${detail}) — handing the failure back to the seat, which may route around it`,
            error: detail,
          });
          cur.outcomes.push({
            step_n: cur.step_n, capability: failedCaps, args: {},
            payload: null, summary: "", error: detail, outcome_id: `${cur.loop_id}:step${cur.step_n}:failed`,
          });
          continue;
        }
        cur.spent = { ...cur.spent, vendor_calls: cur.spent.vendor_calls + estimate };
        for (const o of fresh) {
          cur.step_n++;
          const stamped: LoopOutcome = { ...o, step_n: cur.step_n };
          cur.outcomes.push(stamped);
          await emit({
            step_n: cur.step_n, kind: o.error ? "error" : "act", action: "call",
            capability: o.capability, args: o.args, outcome_id: o.outcome_id,
            narration: o.error
              ? `${o.capability} failed: ${o.error.slice(0, 160)}`
              : `${o.capability} — ${(o.summary || "ran").slice(0, 200)}`,
            // the result rides the STEP as well as the outcome: a read-class
            // capability has no stage_outcomes row, and a hop boundary must
            // not cost the seat the payload it was reasoning over
            payload: { summary: o.summary, result: o.payload },
            error: o.error,
            vendor_calls: vendorCallEstimate({ capability: o.capability, args: o.args, why: "", est_price: "" }),
          });
        }
        continue; // ← the loop: control returns to the planner with the enlarged set
      }

      /* ── PARK: durable waiting (X51.2) ── */
      case "park": {
        const park = normalized.park ?? { why: "the seat parked without stating a wake condition" };
        const hasWake = park.wake_after_minutes != null || !!park.wake_event;
        cur.step_n++;
        // A park with no wake condition would sleep forever — it becomes a
        // short timer with the defect NAMED, never an invisible stall.
        const wake = hasWake
          ? {
              ...(park.wake_after_minutes != null ? { after_minutes: park.wake_after_minutes } : {}),
              ...(park.wake_event ? { event: park.wake_event } : {}),
              ...(park.wake_ref ? { ref: park.wake_ref } : {}),
              why: park.why,
            }
          : { after_minutes: 10, why: `${park.why} [no wake condition was named — defaulted to a 10-minute timer so the run cannot sleep forever]` };
        await emit({
          step_n: cur.step_n, kind: "park", action: "park",
          narration: hasWake
            ? `parking — ${park.why}${park.wake_after_minutes != null ? ` (waking in ${park.wake_after_minutes} min)` : ""}${park.wake_event ? ` (waking on ${park.wake_event})` : ""}`
            : `parking — ${park.why}; no wake condition was named, so a 10-minute timer was set rather than sleeping forever`,
          payload: { wake },
        });
        return { exit: "parked", exitNote: park.why, wake, state: cur, steps };
      }

      /* ── COMPOSE: the board the desk sees ── */
      case "compose": {
        cur.step_n++;
        return finishCompose(cur, ports, steps, emit, override ?? "the seat judged the board ready");
      }

      /* ── CLARIFY: one question back to the desk ── */
      case "clarify": {
        const q = normalized.question ?? "the seat asked for clarification without stating the question";
        cur.step_n++;
        await emit({ step_n: cur.step_n, kind: "clarify", action: "clarify", narration: `asking the desk: ${q}`, payload: { question: q } });
        return { exit: "clarify", exitNote: q, wake: null, state: cur, steps };
      }

      /* ── STOP ── */
      case "stop": {
        cur.step_n++;
        const note = normalized.reasoning || "the seat judged there is nothing further worth commissioning";
        await emit({ step_n: cur.step_n, kind: "compose", action: "stop", narration: `stopping — ${note}` });
        return { exit: "stopped", exitNote: note, wake: null, state: cur, steps };
      }
    }
  }
}

async function finishCompose(
  cur: LoopState,
  ports: LoopEnginePorts,
  steps: PersistedStep[],
  emit: (s: PersistedStep) => Promise<void>,
  note: string,
): Promise<LoopRunResult> {
  if (!ports.compose) {
    await emit({
      step_n: cur.step_n, kind: "compose", action: "compose",
      narration: `composing the board — ${note}`,
      payload: { note },
    });
    return { exit: "composed", exitNote: note, wake: null, state: cur, steps };
  }
  try {
    const composed = await ports.compose(cur);
    await emit({
      step_n: cur.step_n, kind: "compose", action: "compose",
      narration: composed.narration,
      payload: { ...composed.payload, note },
    });
    return { exit: "composed", exitNote: note, wake: null, state: cur, steps };
  } catch (e) {
    const detail = (e as Error).message.slice(0, 300);
    await emit({
      step_n: cur.step_n, kind: "error", action: "compose",
      narration: `the board could not be composed (${detail}) — every instrument outcome stays persisted and citable, so a re-run composes from them without re-buying anything`,
      error: detail,
    });
    return { exit: "failed", exitNote: `compose failed: ${detail}`, wake: null, state: cur, steps };
  }
}

/** The budget line the planner prompt carries — re-exported for the seat. */
export { budgetLine };
