/**
 * X51 — the loop's vocabulary: what a planner turn may say, what a step is,
 * and what the loop carries between steps.
 *
 * The one field that is REQUIRED and load-bearing is `narration` (X51.4):
 * every planner turn emits one broker-grade line, and the schema forces it.
 * A step that cannot be read by the desk is a step that did not happen as far
 * as the desk is concerned — re-runs and errors narrate too.
 */
import type { Seat } from "@/lib/copilot/reasoning-loop";

export type { Seat };

/** What the planner decided to do at this step. */
export type LoopAction = "call" | "park" | "compose" | "clarify" | "stop";

export interface LoopCall {
  capability: string;
  args: Record<string, unknown>;
  why: string;
  /** X43.2.1 — the priced catalog makes cost visible AT DECISION TIME */
  est_price: string;
}

export interface LoopPark {
  /** timer park: re-enter after N minutes (the 12-month history walk, a batch) */
  wake_after_minutes?: number;
  /** event park: re-enter when this worker/event fires (X50.2's mechanism) */
  wake_event?: string;
  /** narrows the event to one subject (an order id, an imo, a batch id) */
  wake_ref?: string;
  why: string;
}

/** The three-dimensional judgment (X14.1b + X44.9), carried on every turn. */
export interface LoopSufficiency {
  count: { target: number; held: number; ok: boolean };
  coverage: { windows_served: number; unserved: string[]; ok: boolean };
  plausibility?: { prior: number | null; held: number; ok: boolean; suspect_instrument?: string };
}

export interface LoopTurn {
  /** X51.4 — REQUIRED. One line, broker-grade, streamed to the desk. */
  narration: string;
  action: LoopAction;
  /** the reasoning behind this step — the audit trail, not the desk surface */
  reasoning: string;
  /** X51.3 — the candidate geometry in play; may change mid-loop */
  pattern?: string;
  calls?: LoopCall[];
  park?: LoopPark;
  question?: string;
  sufficiency?: LoopSufficiency;
}

/** The JSON schema the planner is forced through. `narration` is required. */
export const LOOP_TURN_SCHEMA = {
  name: "loop_turn",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["narration", "action", "reasoning"],
    properties: {
      narration: { type: "string" },
      action: { type: "string", enum: ["call", "park", "compose", "clarify", "stop"] },
      reasoning: { type: "string" },
      pattern: { type: "string" },
      calls: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["capability", "args", "why", "est_price"],
          properties: {
            capability: { type: "string" },
            args: { type: "object" },
            why: { type: "string" },
            est_price: { type: "string" },
          },
        },
      },
      park: {
        type: "object",
        additionalProperties: false,
        required: ["why"],
        properties: {
          wake_after_minutes: { type: "number" },
          wake_event: { type: "string" },
          wake_ref: { type: "string" },
          why: { type: "string" },
        },
      },
      question: { type: "string" },
      sufficiency: {
        type: "object",
        additionalProperties: false,
        properties: {
          count: {
            type: "object", additionalProperties: false, required: ["target", "held", "ok"],
            properties: { target: { type: "number" }, held: { type: "number" }, ok: { type: "boolean" } },
          },
          coverage: {
            type: "object", additionalProperties: false, required: ["windows_served", "unserved", "ok"],
            properties: {
              windows_served: { type: "number" },
              unserved: { type: "array", items: { type: "string" } },
              ok: { type: "boolean" },
            },
          },
          plausibility: {
            type: "object", additionalProperties: false, required: ["prior", "held", "ok"],
            properties: {
              prior: { type: ["number", "null"] }, held: { type: "number" }, ok: { type: "boolean" },
              suspect_instrument: { type: "string" },
            },
          },
        },
      },
    },
  },
} as const;

/** One executed instrument, as the loop transcript holds it. */
export interface LoopOutcome {
  step_n: number;
  capability: string;
  args: Record<string, unknown>;
  /** the ACTUAL payload — the blind-replan defect is not repeated here */
  payload: Record<string, unknown> | null;
  summary: string;
  error: string | null;
  /** the stage outcome this landed as — what a verdict may cite */
  outcome_id: string;
}

export type LoopStepKind = "plan" | "act" | "park" | "wake" | "compose" | "clarify" | "error" | "budget";

export interface LoopStepRow {
  id?: string;
  loop_id: string;
  tenant_id: string;
  step_n: number;
  kind: LoopStepKind;
  action?: string | null;
  capability?: string | null;
  args?: Record<string, unknown>;
  args_hash?: string | null;
  outcome_id?: string | null;
  narration: string;
  payload?: Record<string, unknown>;
  tokens?: number;
  vendor_calls?: number;
  latency_ms?: number | null;
  error?: string | null;
  created_at?: string;
}

export interface LoopBudgets {
  tokens: number;
  vendor_calls: number;
  wall_clock_ms: number;
}

export interface LoopSpent {
  tokens: number;
  vendor_calls: number;
  started_at: string;
}

export interface LoopRecord {
  id: string;
  tenant_id: string;
  thread_id: string | null;
  cargo_order_id: string | null;
  seat: Seat;
  goal: string;
  pattern: string | null;
  status: "running" | "parked" | "done" | "failed";
  step_n: number;
  budgets: LoopBudgets;
  spent: LoopSpent;
  wake_at: string | null;
  wake_event: string | null;
  wake_ref: string | null;
  parked_reason: string | null;
  deadline_at: string;
  exit: string | null;
  exit_note: string | null;
  created_at: string;
}
