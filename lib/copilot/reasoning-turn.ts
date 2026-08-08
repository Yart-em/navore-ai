/**
 * X43.3 — THE WIRE: the reasoning loop, called by the live turn.
 *
 * `reasoning-loop.ts` is the mechanics, `reasoning-seat.ts` is the model.
 * This is what the runner actually calls, and it is the piece whose absence
 * meant the whole layer existed but never ran: the turn ended at
 * `MAX_REPLANS = 1`, a blind re-plan fed a flat status list.
 *
 * Here the turn becomes:
 *   plan → execute → REASON(real payloads) → (execute added calls → REASON)* → compose
 *
 * The added calls go through the SAME validation the plan's calls get — the
 * registry's own zod schema, drop-and-name on failure — and land as ordinary
 * stage outcomes. Nothing the seat commissions bypasses a wall.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getCapability, catalogText } from "@/lib/copilot/registry";
import { executeCapabilityCall, type ExecuteCallEnv, type ExecutedCall as RunnerCall } from "@/lib/copilot/runner";
import { makeReasonPort } from "@/lib/copilot/reasoning-seat";
import {
  runReasoningLoop, resolveSeat,
  type AdditionalCall, type ExecutedCall as LoopCall, type LoopResult, type Seat,
} from "@/lib/copilot/reasoning-loop";

/**
 * X43.3 trigger (a): chat turns whose ask resolves to tonnage_screening /
 * match_run. Detected from the plan's own calls rather than a label, because
 * the label is what the audit found to be the only thing "guided" about the
 * old planner.
 */
export const MATCHING_CAPABILITIES = new Set(["run_matching", "run_cargo_matching"]);

export function isMatchingTurn(results: { capability: string }[]): boolean {
  return results.some((r) => MATCHING_CAPABILITIES.has(r.capability));
}

/** The runner's ExecutedCall → the loop's, carrying the ACTUAL payload. */
export function toLoopCalls(results: RunnerCall[]): LoopCall[] {
  return results.map((r) => ({
    capability: r.capability,
    args: r.args,
    payload: (r.result?.payload as Record<string, unknown> | undefined) ?? null,
    summary: r.result?.summary ?? "",
    error: r.status === "error" || r.status === "dropped" ? (r.note ?? "failed") : null,
    outcome_id: r.outcomeId ?? `${r.capability}:unpersisted`,
  }));
}

export interface ReasoningTurnResult {
  loop: LoopResult;
  /** the results of everything the seat commissioned, in runner shape */
  addedResults: RunnerCall[];
  addedOutcomeIds: string[];
  seat: Seat;
  seatBasis: string;
  goal: string;
}

/**
 * Run the loop for one turn. Returns null when this is not a matching turn —
 * un-migrated ask types keep the thin templates and the old single re-plan
 * (X43.2.2), so nothing else changes behaviour.
 */
export async function runReasoningTurn(args: {
  db: SupabaseClient;
  tenantId: string;
  threadId: string;
  userMessage: string;
  results: RunnerCall[];
  env: ExecuteCallEnv;
  linkedRefs?: { cargo_order_id?: string | null; vessel_imo?: number | null } | null;
  /** tokens already spent this turn (planner + any prior hops) */
  tokensSpent?: number;
  budget?: number;
  /** test seam — inject a scripted seat instead of the model */
  reasonPort?: Parameters<typeof runReasoningLoop>[1]["reason"];
}): Promise<ReasoningTurnResult | null> {
  if (!isMatchingTurn(args.results)) return null;

  const seatRes = resolveSeat({
    cargo_order_id: args.linkedRefs?.cargo_order_id ?? null,
    vessel_imo: args.linkedRefs?.vessel_imo ?? null,
    text: args.userMessage,
  });
  // X21.5 stage 1 — the operational end-goal, stated and persisted so the
  // desk can correct it. The user's own words are the goal until the seat
  // restates them; inventing a goal here would be the model's first
  // uncorrectable assumption.
  const goal = args.userMessage.trim().slice(0, 400) || "find the best tonnage for this cargo";
  await persistOutcome(args.db, args.tenantId, args.threadId, "stated_goal", {
    goal, seat: seatRes.seat, seat_inferred: seatRes.inferred, seat_basis: seatRes.basis,
    ...(seatRes.needsClarification ? { seat_needs_clarification: true } : {}),
  });

  const addedResults: RunnerCall[] = [];
  const addedOutcomeIds: string[] = [];

  const execute = async (calls: AdditionalCall[]): Promise<LoopCall[]> => {
    const out: LoopCall[] = [];
    for (const c of calls) {
      // SAME validation as a plan call — the registry's own schema.
      const cap = getCapability(c.capability);
      if (!cap) {
        const dropped: RunnerCall = { capability: c.capability, args: c.args, status: "dropped", note: "unknown capability — not in the registry" };
        addedResults.push(dropped);
        out.push({ capability: c.capability, args: c.args, payload: null, summary: "", error: dropped.note, outcome_id: `${c.capability}:dropped` });
        continue;
      }
      const parsed = cap.input.safeParse(c.args);
      if (!parsed.success) {
        const note = `args rejected: ${parsed.error.issues[0]?.message ?? "invalid"}`;
        const dropped: RunnerCall = { capability: c.capability, args: c.args, status: "dropped", note };
        addedResults.push(dropped);
        out.push({ capability: c.capability, args: c.args, payload: null, summary: "", error: note, outcome_id: `${c.capability}:dropped` });
        continue;
      }
      const executed = await executeCapabilityCall(args.env, { capability: c.capability, args: c.args, why: c.why });
      addedResults.push(executed);
      if (executed.outcomeId) addedOutcomeIds.push(executed.outcomeId);
      out.push(toLoopCalls([executed])[0]);
    }
    return out;
  };

  const loop = await runReasoningLoop(
    { seat: seatRes.seat, goal, outcomes: toLoopCalls(args.results), tokensSpent: args.tokensSpent ?? 0 },
    {
      reason: args.reasonPort ?? makeReasonPort({ catalogText: catalogText() }),
      execute,
      persist: async (kind, payload) =>
        (await persistOutcome(args.db, args.tenantId, args.threadId, kind, payload)) ?? "unpersisted",
      ...(args.budget != null ? { budget: args.budget } : {}),
    },
  );

  return { loop, addedResults, addedOutcomeIds, seat: seatRes.seat, seatBasis: seatRes.basis, goal };
}

/** A verdict that cannot be persisted is still a verdict — the turn must not
 *  die because the audit trail hiccuped, but the failure is never silent. */
async function persistOutcome(
  db: SupabaseClient, tenantId: string, threadId: string,
  kind: string, payload: Record<string, unknown>,
): Promise<string | null> {
  const { data, error } = await db
    .from("stage_outcomes")
    .insert({ tenant_id: tenantId, thread_id: threadId, kind, payload })
    .select("id")
    .single();
  if (error) return null;
  return (data?.id as string) ?? null;
}
