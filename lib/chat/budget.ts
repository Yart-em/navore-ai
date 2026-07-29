import type { SupabaseClient } from "@supabase/supabase-js";
import type { StageOutcome } from "./types";

/**
 * X21.7 — the ONE thinking budget: 300k vendor-billed tokens per task
 * (thread). Loops bound themselves — every rework/replan/reasoning call
 * spends from the same budget, so a runaway loop starves rather than runs
 * away. Exhaustion is NAMED, never a silently smaller search; the desk may
 * extend with the price shown (a desk decision, not this constant's).
 *
 * What the meter counts in v1: planner + composer + seat tokens — the
 * turn's model seats. Capability-INTERNAL model calls (the sieve, a live
 * ownership refresh) report their own model ids but are outside this meter
 * today — named here, not hidden: the budget the desk sees understates by
 * exactly those calls, and the gap is stated in the exhaustion line.
 * The check runs at TURN START: one in-flight turn can cross the line —
 * that overshoot is by design, and it is named too.
 */
export const TASK_TOKEN_BUDGET = 300_000;

/** The thread's spend so far: plan outcomes carry usage per turn (the
 *  runner writes it); the sum is the ledger. No double-counting across
 *  replans — every turn's total is recorded once, at the pack. */
export function threadTokenSpend(outcomes: StageOutcome[]): number {
  let total = 0;
  for (const o of outcomes) {
    const u = (o.payload as { billed_tokens?: { total?: number } }).billed_tokens;
    if (u && typeof u.total === "number" && Number.isFinite(u.total)) total += u.total;
  }
  return total;
}

/**
 * The ledger's OWN read (round-1 HIGH): loadOutcomes' default window is 20
 * rows — about two sourcing turns of outcomes — so a spend figure derived
 * from it oscillates near zero and 300k never arrives. The budget check
 * sums `turn_usage` outcomes only, over the thread's whole history.
 */
export async function turnUsageSpendTotal(
  db: SupabaseClient,
  tenantId: string,
  threadId: string,
): Promise<number> {
  const { data, error } = await db
    .from("stage_outcomes")
    .select("payload")
    .eq("tenant_id", tenantId)
    .eq("thread_id", threadId)
    .eq("kind", "turn_usage")
    .limit(2000);
  if (error) throw new Error(`turn_usage ledger read failed: ${error.message}`);
  let total = 0;
  for (const r of data ?? []) {
    const u = (r.payload as { billed_tokens?: { total?: number } }).billed_tokens;
    if (u && typeof u.total === "number" && Number.isFinite(u.total)) total += u.total;
  }
  return total;
}
