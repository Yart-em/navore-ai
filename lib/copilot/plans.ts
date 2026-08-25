/**
 * X12.3 — ask-type taxonomy. The planner is GUIDED, not free: it selects a
 * template and parameterizes it rather than inventing a strategy. Templates
 * are data, one per ask type; the planner's schema-forced output names the
 * ask type and the capability calls, and the runner holds it to this catalog.
 *
 * Each template: the default capability order, how many of those are
 * engine-class (the runner's ≤2 engine cap accounts against this), and the
 * degrade note — the one plain sentence the reply carries when the source is
 * missing (X12.2 step 5: a gap is an answer, and it is named).
 *
 * Unknown ask → the planner maps to the nearest template with a declared
 * stretch, or asks exactly ONE clarifying question — never both, never more.
 */

export const ASK_TYPES = [
  "tonnage_screening",
  "cargo_screening",
  "match_run",
  "estimate",
  "market_read",
  "timing",
  "voyage_status",
  "laytime_claim",
  "counterparty_history",
  "thread_recall",
  "capability_question",
] as const;
export type AskType = (typeof ASK_TYPES)[number];

export interface PlanTemplate {
  /** planner-facing: when this template applies */
  when: string;
  /** default capabilities, in execution order (reads before engines) */
  capabilities: string[];
  /** how many of those are engine-class (runner cap accounting) */
  engineRuns: number;
  /** the degrade sentence when the primary source is absent */
  degradeNote: string;
}

export const PLAN_TEMPLATES: Record<AskType, PlanTemplate> = {
  tonnage_screening: {
    when: "who is open, where — vessel availability by area/range/class",
    capabilities: ["tonnage_search", "port_call_history", "insurance_read", "vessel_ownership", "sieve_recheck"],
    engineRuns: 0,
    degradeNote: "no corroborated tonnage in range — checked own positions, the released market plane, and AIS-inferred openings",
  },
  cargo_screening: {
    when: "what stems are working — cargo availability by lane/commodity",
    capabilities: ["cargo_search", "market_read", "fixture_search"],
    engineRuns: 0,
    degradeNote: "no stems in that range on the ledgers checked — own extraction plus the released market plane",
  },
  match_run: {
    when: "rank candidates for a cargo (vessels) or for a vessel (stems) by TCE",
    capabilities: ["run_matching", "run_cargo_matching", "market_read"],
    engineRuns: 1, // exactly one of the two funnels per ask — the planner picks
    degradeNote: "matching could not run — the funnel's inputs were incomplete (named per missing field)",
  },
  estimate: {
    when: "price a voyage — full estimate with the estimate card",
    capabilities: ["run_estimate", "insurance_read"],
    engineRuns: 1,
    degradeNote: "the estimate engine could not price this — its missing inputs are named in the outcome",
  },
  market_read: {
    when: "cell level and basis for a lane or class — what the market is doing",
    capabilities: ["market_read", "nego_reads", "timing_verdict"],
    engineRuns: 0,
    degradeNote: "no market coverage for that class/lane — the cell set does not extend there",
  },
  timing: {
    when: "fix now or wait — the five-slot verdict",
    capabilities: ["timing_verdict", "market_read", "signals_impact"],
    engineRuns: 0,
    degradeNote: "the timing verdict is unavailable — its inputs (momentum, pressure, nego-lead) are named per slot",
  },
  voyage_status: {
    when: "where is my ship — position, ETA vs CP, demurrage projection",
    capabilities: ["voyage_status", "signals_impact", "insurance_read"],
    engineRuns: 0,
    degradeNote: "no live voyage matches — check the fixture linkage or the vessel's IMO",
  },
  laytime_claim: {
    when: "laytime/demurrage math from a statement of facts",
    capabilities: ["thread_search", "run_laytime"],
    engineRuns: 1,
    degradeNote: "no statement of facts found in this thread — upload or reference the SoF first",
  },
  counterparty_history: {
    when: "what do we know about this counterparty — fixtures, levels, relationship",
    // X16.0: the mailbox waterfall leads — a vessel the desk has seen comes
    // with a channel attached, and that path is checked before anything else
    capabilities: ["mailbox_xref", "client_profile", "fixture_search", "nego_reads"],
    engineRuns: 0,
    degradeNote: "no history with that counterparty on the ledgers checked",
  },
  thread_recall: {
    when: "what was said — recall from this thread/deal. MEMORY-ONLY: the planner must know when NOT to fetch; capabilities stay empty",
    capabilities: [],
    engineRuns: 0,
    degradeNote: "nothing in the thread answers that — the thread's coverage is stated honestly",
  },
  capability_question: {
    when: "what can you do — answered from the registry catalog, honestly; no fetching",
    capabilities: [],
    engineRuns: 0,
    degradeNote: "",
  },
};

/** The runner's hard caps (X12.2 step 2). */
export const MAX_CAPABILITY_CALLS = 8;
export const MAX_ENGINE_RUNS = 2;
/* X55.4: MAX_REPLANS is DEAD. The chain-era "one re-plan" constant bounded the
 * resolution path's thinking by step count; the resolution path is the X51
 * loop now, bounded by BUDGETS (tokens / vendor calls / wall-clock), and the
 * constant died with the chain. The ONE-REVISION doctrine survives for exactly
 * one place — the legacy non-resolution monolith turn (lib/copilot/runner.ts),
 * where the `!input.plan` guard (not a counter) is what stops the recursion —
 * and the chat chain's own `replanned` flag. The boundary: resolution = loop,
 * everything else = the single-revision chat turn. */

/** Template integrity is asserted in tests: every capability named here must
 *  exist in the registry, and engineRuns must match the registry's class. */
