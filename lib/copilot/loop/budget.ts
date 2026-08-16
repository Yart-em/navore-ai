/**
 * X51.1 — BOUNDS ARE BUDGETS, NOT STEP COUNTS.
 *
 * The chain bounded itself by hops (MAX_REPLANS=1, CHAIN_MAX_HOPS=24) because
 * it executed a fixed plan; a reason–act loop cannot be bounded that way
 * without capping the reasoning itself. What actually needs bounding is
 * SPEND: vendor calls, tokens, and wall-clock. The planner reasons against
 * the priced catalog (X43.2.1), so the ceilings must be things it can see and
 * price a next step against.
 *
 * Hitting a ceiling is a VISIBLE PARKED STATE, never a silent stop: the loop
 * parks with wake_event='desk_raise' and narrates what it would cost to go on.
 * The desk raises the ceiling and the loop resumes with its context intact.
 */
import { CAPABILITY_REGISTRY } from "@/lib/copilot/registry";
import type { LoopBudgets, LoopCall, LoopSpent } from "@/lib/copilot/loop/types";

/** Defaults sized from the X50 measurements: a warm-basin resolve is meant to
 *  fit inside a fraction of this; a cold Pacific basin is meant to fit at all. */
export const DEFAULT_LOOP_BUDGETS: LoopBudgets = {
  tokens: 600_000,
  vendor_calls: 400,
  wall_clock_ms: 6 * 3600_000, // 6 h — parked waits are inside the wall clock by design
};

/** Reserve enough token headroom that COMPOSE can still run after the last plan. */
export const COMPOSE_RESERVE_TOKENS = 25_000;

/**
 * Runaway backstop — NOT the bound. A loop that has taken this many steps
 * without exhausting a budget is a bug (a planner oscillating between two
 * calls), and it stops visibly rather than spending the whole ceiling on it.
 */
export const LOOP_RUNAWAY_STEPS = 200;

/**
 * The instruments that consume VENDOR THROUGHPUT — the minutes-and-concurrency
 * resource, not the money one.
 *
 * This list is EXPLICIT rather than derived from the VoI `cost` tag, and that
 * is the point: X51.6 reprices the AIS instruments as "free in money, priced
 * in minutes", so a budget keyed on the money tag would have silently stopped
 * counting every sweep the moment the catalog told the truth about dollars.
 * The throughput budget and the money tag answer different questions and must
 * not share a source.
 */
const THROUGHPUT_INSTRUMENTS = new Set([
  "commission_sweep", "sweep_basin", "ais_repoll", "vessel_history_window", "run_risk_gate", "enrich_contacts",
]);

const moneyCost = new Map(CAPABILITY_REGISTRY.map((c) => [c.name, c.voi?.cost ?? "free"]));

/** X51.6: the instruments that spend the desk's actual money, named. */
export function costsRealMoney(capability: string): boolean {
  return capability === "enrich_contacts" && moneyCost.get(capability) === "priced";
}

/**
 * What a call will cost in VENDOR CALLS, before it runs. Estimates are
 * deliberately conservative (over-estimate rather than under): a budget that
 * under-counts is a budget that does not bind, which is how the 895-statics
 * 429 storm happened without anything stopping it.
 */
export function vendorCallEstimate(call: LoopCall): number {
  // NOTE: run_matching is not counted here and that is deliberate — the lane
  // it starts has its OWN vendor budget (X44.13b binds price inside the lane,
  // never at the call site). Double-counting it would make the loop park at a
  // ceiling for spend it does not control; the lane's ledger is the truth for
  // lane spend, and this budget covers what the LOOP buys directly.
  if (!THROUGHPUT_INSTRUMENTS.has(call.capability)) return 0;
  const a = call.args ?? {};
  switch (call.capability) {
    case "ais_repoll":
      return Array.isArray(a.imos) ? a.imos.length : 1;
    case "vessel_history_window":
      return Math.max(1, Number(a.months ?? 12)); // ~one call per month walked
    case "run_risk_gate":
      // the window's price across the shortlist, ledger-capped — the most
      // expensive instrument in the flow (X43.4b.2)
      return Array.isArray(a.candidates) ? Math.min(20, a.candidates.length) * Math.max(1, Number(a.window_months ?? 12)) : 20;
    case "commission_sweep":
      return a.mode === "census" ? 200 : 40;
    case "sweep_basin":
      return a.mode === "census" ? 200 : 1;
    case "enrich_contacts":
      return Array.isArray(a.company_ids) ? a.company_ids.length : 1;
    default:
      return 1;
  }
}

/**
 * X51.6 team task 2 — THE SPEND METER, in the seat's own terms.
 *
 * "Reason against prices" needs a dashboard or it is an instruction to
 * imagine. Time first, because time is what runs out before a laycan.
 */
export function spendMeter(budgets: LoopBudgets, spent: LoopSpent, now: Date): string {
  const elapsedMin = Math.round((now.getTime() - Date.parse(spent.started_at)) / 60_000);
  const wallMin = Math.round(budgets.wall_clock_ms / 60_000);
  return [
    "SPEND METER (time is the scarce one; money is BetterContact and your tokens):",
    `  · vendor throughput: ${spent.vendor_calls}/${budgets.vendor_calls} calls — free in money, priced in MINUTES against a concurrency ceiling`,
    `  · wall clock: ${elapsedMin} min of ${wallMin} min (parked waits count)`,
    `  · tokens: ${spent.tokens.toLocaleString()}/${budgets.tokens.toLocaleString()} — real money`,
    "  Hitting a ceiling PARKS this run for the desk's approval; it never fails it. Price the next step against these.",
  ].join("\n");
}

export type BudgetVerdictKind = "ok" | "tokens" | "vendor_calls" | "wall_clock" | "deadline" | "runaway";

export interface BudgetVerdict {
  ok: boolean;
  kind: BudgetVerdictKind;
  /** the desk-facing sentence: what was spent, what a further step costs */
  note: string;
}

export function budgetCheck(args: {
  budgets: LoopBudgets;
  spent: LoopSpent;
  now: Date;
  deadline_at: string;
  step_n: number;
  /** the calls the planner is about to make, if any — checked BEFORE spending */
  planned?: LoopCall[];
}): BudgetVerdict {
  const { budgets, spent, now } = args;
  if (args.step_n >= LOOP_RUNAWAY_STEPS) {
    return {
      ok: false, kind: "runaway",
      note:
        `the loop reached ${args.step_n} steps without exhausting a budget — that is a planner oscillation, not a ` +
        `resolution. Stopped visibly; the transcript replays from loop_steps.`,
    };
  }
  // The two CLOCK ceilings park like the others, but they are honest about
  // the remedy: a token or vendor ceiling can be raised on the same run,
  // while a clock that has run out cannot be un-run. The continuation is a
  // fresh run — which is cheap, because the instruments' outcomes are reused
  // within their freshness rather than re-bought.
  if (now.getTime() > Date.parse(args.deadline_at)) {
    return {
      ok: false, kind: "deadline",
      note:
        `the loop passed its deadline (${args.deadline_at}) — parked, with everything gathered persisted and citable. ` +
        `Continue by starting a fresh resolve on the same order: the instrument outcomes are reused inside their ` +
        `freshness, so nothing is re-bought.`,
    };
  }
  const elapsed = now.getTime() - Date.parse(spent.started_at);
  if (Number.isFinite(elapsed) && elapsed > budgets.wall_clock_ms) {
    return {
      ok: false, kind: "wall_clock",
      note:
        `wall-clock ceiling reached: ${Math.round(elapsed / 60_000)} min of ${Math.round(budgets.wall_clock_ms / 60_000)} min ` +
        `(parked waits count toward it by design). Parked — continue with a fresh resolve on the same order, which ` +
        `re-reads rather than re-buys.`,
    };
  }
  if (spent.tokens >= budgets.tokens - COMPOSE_RESERVE_TOKENS) {
    return {
      ok: false, kind: "tokens",
      note:
        `token budget reached: ${spent.tokens.toLocaleString()} of ${budgets.tokens.toLocaleString()} spent, ` +
        `${COMPOSE_RESERVE_TOKENS.toLocaleString()} reserved so the board can still be composed. Composing from what is held.`,
    };
  }
  const wouldSpend = (args.planned ?? []).reduce((s, c) => s + vendorCallEstimate(c), 0);
  if (spent.vendor_calls + wouldSpend > budgets.vendor_calls) {
    return {
      ok: false, kind: "vendor_calls",
      note:
        `vendor ceiling would be breached: ${spent.vendor_calls} spent, this step estimates ${wouldSpend} more, ` +
        `ceiling ${budgets.vendor_calls}. Parked BEFORE the spend — raise the ceiling and the same step runs.`,
    };
  }
  return { ok: true, kind: "ok", note: "" };
}

/** The line the planner sees each turn — budgets are useless if invisible. */
export function budgetLine(budgets: LoopBudgets, spent: LoopSpent, now: Date): string {
  const elapsedMin = Math.round((now.getTime() - Date.parse(spent.started_at)) / 60_000);
  return (
    `BUDGET: tokens ${spent.tokens.toLocaleString()}/${budgets.tokens.toLocaleString()} · ` +
    `vendor calls ${spent.vendor_calls}/${budgets.vendor_calls} · ` +
    `elapsed ${elapsedMin} min/${Math.round(budgets.wall_clock_ms / 60_000)} min. ` +
    `Price the next step against this: hitting a ceiling parks the run for desk approval, it does not fail it.`
  );
}
