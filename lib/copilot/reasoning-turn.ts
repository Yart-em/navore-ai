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
import { executeCapabilityCall, type ExecuteCallEnv, type ExecutedCall as RunnerCall , argRejectionNote } from "@/lib/copilot/runner";
import { makeReasonPort, produceBehaviorVerdicts } from "@/lib/copilot/reasoning-seat";
import {
  runReasoningLoop, resolveSeatWithDeskDefault, readDeskDefaultSeat, applyVerdictAuthority, dropForgedVerdicts,
  type AdditionalCall, type ExecutedCall as LoopCall, type LoopResult, type Seat,
  type BehaviorVerdict, type ForgedDrop,
} from "@/lib/copilot/reasoning-loop";

/**
 * X43.3 trigger (a): chat turns whose ask resolves to tonnage_screening /
 * match_run. Detected from the plan's own calls rather than a label, because
 * the label is what the audit found to be the only thing "guided" about the
 * old planner.
 */
export const MATCHING_CAPABILITIES = new Set(["run_matching", "run_cargo_matching", "board_read"]);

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
  /** X43.4a — one verdict per candidate, on the FULL list */
  behaviorVerdicts: BehaviorVerdict[];
  /** verdicts refused as forged provenance, or as assertions with no evidence */
  forged: ForgedDrop[];
  /** authority refusals: promotions past a hard gate, vessels added by assertion */
  authorityRefusals: string[];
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
  /** test seam — inject scripted behavioural verdicts */
  behaviorPort?: (a: { seat: Seat; goal: string; rows: Record<string, unknown>[]; outcomes: LoopCall[] })
    => Promise<{ verdicts: BehaviorVerdict[]; dropped: ForgedDrop[] }>;
}): Promise<ReasoningTurnResult | null> {
  if (!isMatchingTurn(args.results)) return null;

  // X52.9.6: the desk's DECLARED default seat (desks.default_seat / market_role,
  // 0126) is read FIRST — it wins over any per-thread inference; a null default
  // keeps resolveSeat's per-thread inference exactly as it was.
  const seatRes = resolveSeatWithDeskDefault(
    {
      cargo_order_id: args.linkedRefs?.cargo_order_id ?? null,
      vessel_imo: args.linkedRefs?.vessel_imo ?? null,
      text: args.userMessage,
    },
    await readDeskDefaultSeat(args.db, args.env.deskId),
  );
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
        const note = argRejectionNote(parsed.error);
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

  // ── X43.4a: per-vessel behavioural verdicts, on the FULL ranked list ──
  // Steps 4-6 of the playbook are not aggregate judgments: each vessel's
  // reasoning is a first-class record. Run AFTER the loop settles, so the
  // verdicts judge the final candidate set rather than an interim one.
  let behaviorVerdicts: BehaviorVerdict[] = [];
  let forged: ForgedDrop[] = [];
  let authorityRefusals: string[] = [];
  const allCalls = [...toLoopCalls(args.results), ...toLoopCalls(addedResults)];
  const ranked = candidateRows(allCalls);
  if (ranked.length > 0 && loop.exit !== "clarify") {
    try {
      const produced = args.behaviorPort
        ? await args.behaviorPort({ seat: seatRes.seat, goal, rows: ranked, outcomes: allCalls })
        : await produceBehaviorVerdicts({ seat: seatRes.seat, goal, rows: ranked, outcomes: allCalls });
      // The forgery check runs HERE, on whatever the producer returned —
      // not inside one implementation of the port. A guard that lives in the
      // adapter is a guard the next producer silently skips; this is the
      // boundary that owns the invariant. (Idempotent: the seat filters too.)
      const checked = dropForgedVerdicts(produced.verdicts, allCalls.map((c) => c.outcome_id));
      forged = [...produced.dropped, ...checked.dropped];
      // the authority bounds are ENFORCED here, not requested in the prompt
      const applied = applyVerdictAuthority(
        ranked.map((r) => ({
          name: String(r.name ?? ""),
          hard_gate_failed: r.hard_gate_failed === true,
          be_freight_usd_mt: (r.be_freight_usd_mt as number | null) ?? null,
        })),
        checked.kept,
      );
      authorityRefusals = applied.refusals;
      behaviorVerdicts = applied.rows.map((x) => x.verdict).filter((v): v is BehaviorVerdict => v != null);
      for (const v of behaviorVerdicts) {
        await persistOutcome(args.db, args.tenantId, args.threadId, "behavior_verdict", v as unknown as Record<string, unknown>);
      }
    } catch (e) {
      // the verdicts are an OVERLAY: losing them costs the reason strings,
      // never the list — and the loss is named rather than silent
      authorityRefusals.push(`the behavioural verdicts failed (${(e as Error).message.slice(0, 160)}) — the ranked list stands on the engine's own gates, unannotated`);
    }
  }

  return {
    loop, addedResults, addedOutcomeIds, behaviorVerdicts, forged, authorityRefusals,
    seat: seatRes.seat, seatBasis: seatRes.basis, goal,
  };
}

/**
 * The candidate rows the verdicts judge — the FULL set the lane returned
 * (X43.5), never a top slice. Reads whichever matching call produced them.
 */
export function candidateRows(calls: LoopCall[]): Record<string, unknown>[] {
  for (const c of calls) {
    if (!MATCHING_CAPABILITIES.has(c.capability)) continue;
    const set = c.payload?.candidate_set;
    if (Array.isArray(set) && set.length) return set as Record<string, unknown>[];
  }
  return [];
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
