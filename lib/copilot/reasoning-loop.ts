/**
 * X43.3 — THE REASONING LOOP: plan → execute → reason → (execute → reason)* → compose.
 *
 * The defect this repeals (X43.0.1): the runner is model-free by design, the
 * planner plans BLIND, and the only mid-turn return of control is one
 * mechanically-triggered re-plan that receives a flat status list — capability
 * name + error note, never the result payloads. The model's first sight of any
 * datum is the composer, whose job is narration under verifyNumbers, not
 * judgment. There is no sufficiency check and no rework loop anywhere.
 *
 * Here the reasoning seat receives the ACTUAL result payloads, judges whether
 * the goal is served, and may commission more capability calls — which run
 * through the same validated runner path and return control to it. Only its
 * own `sufficient` verdict, a `clarify` question, or the token budget ends the
 * turn. MAX_REPLANS is repealed on this path (X43.3.7: "there is no (d)").
 *
 * Everything here is orchestration and judgment plumbing. The seat never
 * computes a number (X43.6) — engines do, and this module cannot reach one.
 * The loop mechanics are pure functions over injected `reason`/`execute`
 * ports, so the whole contract is testable without a live model.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/** X21.7 — the turn's token ceiling; the loop bounds itself by spending it. */
export const TASK_TOKEN_BUDGET = 300_000;

/** Reserve enough headroom that COMPOSE can still run after the last REASON. */
export const COMPOSE_RESERVE_TOKENS = 20_000;

export type Seat = "shipowner" | "charterer";

/**
 * X43.3a — the standing frame, before anything else in every backbone call in
 * this flow: planner, every REASON hop, every behavior_verdict batch, the
 * sieve recheck, the composer. A missing or wrong-seat frame is a red eval.
 */
export function brokerFrame(seat: Seat): string {
  const acting = seat === "shipowner" ? "shipowner" : "charterer/shipper";
  return (
    "You are a shipbroker. Your goal is to present the best possible solution " +
    `for your client. In this task you are acting for the ${acting}.`
  );
}

/** The goal line threaded immediately after the frame in every later prompt. */
export function goalLine(goal: string): string {
  return `The goal is to help this desk execute this task the best way: ${goal}`;
}

export interface SeatResolution {
  seat: Seat;
  /** stated as an inference the desk can correct — never a silent guess */
  inferred: boolean;
  basis: string;
  /** true when the seat genuinely flips the answer and the ask is ambiguous */
  needsClarification: boolean;
}

/**
 * X43.3a — the seat is resolved from the ask, never guessed silently.
 * A cargo in hand → charterer (ranking leads with required freight to
 * breakeven, X2). A vessel in hand → shipowner (ranking leads with TCE, X3).
 */
export function resolveSeat(ask: { cargo_order_id?: string | null; vessel_imo?: number | null; text?: string | null }): SeatResolution {
  const t = (ask.text ?? "").toLowerCase();
  const hasCargo = !!ask.cargo_order_id || /\bcargo\b|\bstem\b|\bfind (me )?(a )?(vessel|ship|tonnage)\b|suitable vessels?/.test(t);
  const hasVessel = !!ask.vessel_imo || /\bmy (ship|vessel)\b|\bopen (ship|vessel|tonnage)\b|find (me )?(a )?cargo\b/.test(t);
  if (hasCargo && !hasVessel) {
    return { seat: "charterer", inferred: !ask.cargo_order_id, basis: "a cargo in hand — the X2 seat; the ranking leads with required freight to breakeven", needsClarification: false };
  }
  if (hasVessel && !hasCargo) {
    return { seat: "shipowner", inferred: !ask.vessel_imo, basis: "a vessel in hand — the X3 inverse funnel; the ranking leads with TCE", needsClarification: false };
  }
  if (hasCargo && hasVessel) {
    return { seat: "charterer", inferred: true, basis: "both a cargo and a vessel are named — defaulting to the cargo seat, stated as an inference the desk can correct", needsClarification: true };
  }
  return { seat: "charterer", inferred: true, basis: "no explicit side in the ask — defaulting to the cargo seat, stated as an inference the desk can correct", needsClarification: false };
}

/**
 * X52.9.6 — the desk's DECLARED default seat (0126: desks.default_seat,
 * falling back to desks.market_role). An explicit desk default wins over ANY
 * per-thread inference; null (no desk on the session, no default declared,
 * an unreadable row) keeps today's inference EXACTLY. A read failure
 * degrades to inference, never blocks the turn.
 */
export async function readDeskDefaultSeat(
  db: SupabaseClient,
  deskId: string | null | undefined,
): Promise<Seat | null> {
  if (!deskId) return null;
  const { data, error } = await db
    .from("desks")
    .select("market_role, default_seat")
    .eq("id", deskId)
    .maybeSingle();
  if (error || !data) return null;
  const seat = ((data.default_seat as string | null) ?? (data.market_role as string | null)) ?? null;
  return seat === "shipowner" || seat === "charterer" ? seat : null;
}

/** resolveSeat with the desk default applied: the declared default wins. */
export function resolveSeatWithDeskDefault(
  ask: { cargo_order_id?: string | null; vessel_imo?: number | null; text?: string | null },
  deskDefault: Seat | null,
): SeatResolution {
  if (deskDefault == null) return resolveSeat(ask);
  return {
    seat: deskDefault,
    inferred: false,
    basis: `the desk's declared default seat (desks.default_seat / market_role = ${deskDefault}, 0126) — an explicit desk default wins over any inferred seat (X52.9.6)`,
    needsClarification: false,
  };
}

/** X43.3.4 — the schema-forced verdict. `waiting` is X43.4b.3's loop state. */
export type SufficiencyVerdict = "sufficient" | "insufficient" | "clarify" | "waiting";

export interface AdditionalCall {
  capability: string;
  args: Record<string, unknown>;
  why: string;
  /** X43.2.1: the priced catalog makes this visible at decision time */
  est_price: string;
}

export interface SufficiencyOutcome {
  verdict: SufficiencyVerdict;
  /** test 1 — COUNT */
  count_assessment: { target: number; held: number; ok: boolean };
  /** test 2 — COVERAGE; an unserved laycan window is a geographic-expansion trigger */
  coverage_assessment: { laycan_windows_served: number; unserved: string[]; ok: boolean };
  /** X44.9 test 3 — PLAUSIBILITY against the basin's own base rate. Every
   *  silent failure of the 2026-08-09 QA week (row caps, a 13%-swept circle,
   *  a band built on the wrong constants) LOOKED like a thin market. No
   *  arithmetic catches that; a prior does. */
  plausibility_assessment?: { prior: number | null; held: number; ok: boolean; suspect_instrument?: string };
  analysis: string;
  additional_calls?: AdditionalCall[];
  question?: string;
  /** X43.4b.3 — the live progress line while a slow instrument runs */
  progress?: string;
}

export const SUFFICIENCY_SCHEMA = {
  name: "sufficiency_verdict",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["verdict", "count_assessment", "coverage_assessment", "analysis"],
    properties: {
      verdict: { type: "string", enum: ["sufficient", "insufficient", "clarify", "waiting"] },
      count_assessment: {
        type: "object", additionalProperties: false,
        required: ["target", "held", "ok"],
        properties: { target: { type: "number" }, held: { type: "number" }, ok: { type: "boolean" } },
      },
      coverage_assessment: {
        type: "object", additionalProperties: false,
        required: ["laycan_windows_served", "unserved", "ok"],
        properties: {
          laycan_windows_served: { type: "number" },
          unserved: { type: "array", items: { type: "string" } },
          ok: { type: "boolean" },
        },
      },
      plausibility_assessment: {
        type: "object", additionalProperties: false,
        required: ["prior", "held", "ok"],
        properties: {
          prior: { type: ["number", "null"] },
          held: { type: "number" },
          ok: { type: "boolean" },
          suspect_instrument: { type: "string" },
        },
      },
      analysis: { type: "string" },
      additional_calls: {
        type: "array",
        items: {
          type: "object", additionalProperties: false,
          required: ["capability", "args", "why", "est_price"],
          properties: {
            capability: { type: "string" }, args: { type: "object" },
            why: { type: "string" }, est_price: { type: "string" },
          },
        },
      },
      question: { type: "string" },
      progress: { type: "string" },
    },
  },
} as const;

/**
 * X43.3 rule 1 — sufficiency is TWO-DIMENSIONAL (X14.1b verbatim): COUNT and
 * COVERAGE are separate tests. A run that meets its count target while leaving
 * a laycan window unserved is NOT sufficient — the unserved window is a
 * geographic-expansion trigger (new circles within the cone, proposed with
 * their price), never "re-poll later".
 */
export function twoDimensionallySufficient(v: Pick<SufficiencyOutcome, "count_assessment" | "coverage_assessment">): boolean {
  return v.count_assessment.ok === true && v.coverage_assessment.ok === true;
}

/**
 * X44.9 — sufficiency is THREE-dimensional. Count and coverage ask "is this
 * enough for the desk"; plausibility asks "is this board even believable for
 * this market". Six candidates for a Danube wheat cargo is not a market
 * condition, it is an instrument failure — and every truncation bug this
 * codebase has produced looked exactly like a thin market.
 */
export function plausible(v: Pick<SufficiencyOutcome, "plausibility_assessment">): boolean {
  const p = v.plausibility_assessment;
  if (!p || p.prior == null) return true;   // no prior to judge against — not a failure
  return p.ok === true;
}

export function threeDimensionallySufficient(
  v: Pick<SufficiencyOutcome, "count_assessment" | "coverage_assessment" | "plausibility_assessment">,
): boolean {
  return twoDimensionallySufficient(v) && plausible(v);
}

/** A verdict claiming `sufficient` while a dimension fails is not sufficient. */
export function normalizeVerdict(v: SufficiencyOutcome): SufficiencyOutcome {
  // X44.9 — a board an order of magnitude under the market's own base rate is
  // overridden BEFORE the count/coverage check, because the instruments are
  // the thing in doubt and no amount of "enough candidates" fixes a truncated
  // read. The seat names which instrument it suspects.
  if (v.verdict === "sufficient" && !plausible(v)) {
    const p = v.plausibility_assessment!;
    return {
      ...v,
      verdict: "insufficient",
      analysis:
        `${v.analysis}\n[X44.9] the board holds ${p.held} against a market prior of ${p.prior} for this basin — ` +
        "an order of magnitude under the base rate is not a thin market, it is an INSTRUMENT FAILURE. " +
        `SUSPECT THE INSTRUMENTS, NOT THE MARKET${p.suspect_instrument ? `: ${p.suspect_instrument}` : ""} — ` +
        "check sweep coverage, the statics answer rate, and the band's own arithmetic before composing.",
    };
  }
  if (v.verdict === "sufficient" && !twoDimensionallySufficient(v)) {
    const unserved = v.coverage_assessment.unserved.join(", ");
    return {
      ...v,
      verdict: "insufficient",
      analysis:
        `${v.analysis}\n[loop] the seat returned "sufficient" while a dimension still fails ` +
        `(count ok=${v.count_assessment.ok}, coverage ok=${v.coverage_assessment.ok}` +
        `${unserved ? `, unserved: ${unserved}` : ""}) — sufficiency is two-dimensional (X14.1b) and the ` +
        `claim is overridden, not accepted.`,
    };
  }
  return v;
}

/* ─────────────────────────── the loop ─────────────────────────── */

export interface ExecutedCall {
  capability: string;
  args: Record<string, unknown>;
  /** the ACTUAL payload — never a status line (the audit's blind-replan defect) */
  payload: Record<string, unknown> | null;
  summary: string;
  error: string | null;
  /** the stage outcome this landed as — what a verdict may cite */
  outcome_id: string;
}

export interface ReasonInput {
  seat: Seat;
  goal: string;
  /** every result gathered so far, payloads included */
  outcomes: ExecutedCall[];
  /** which pass this is, 1-based */
  pass: number;
  tokensSpent: number;
}

export interface LoopPorts {
  /** the REASON hop — receives real payloads, returns the schema-forced verdict */
  reason: (input: ReasonInput) => Promise<{ verdict: SufficiencyOutcome; tokens: number }>;
  /** the EXECUTE hop — the SAME validated runner path as plan calls */
  execute: (calls: AdditionalCall[]) => Promise<ExecutedCall[]>;
  /** persist a stage outcome; returns its id so verdicts can cite it */
  persist?: (kind: "sufficiency_verdict", payload: Record<string, unknown>) => Promise<string>;
  budget?: number;
}

export interface LoopResult {
  /** every verdict in order — the trace the acceptance reads */
  verdicts: SufficiencyOutcome[];
  /** every call executed after the original plan, in order */
  addedCalls: AdditionalCall[];
  outcomes: ExecutedCall[];
  /** why the loop stopped */
  exit: "sufficient" | "clarify" | "waiting" | "budget_exhausted";
  exitNote: string;
  tokensSpent: number;
  passes: number;
}

/**
 * The loop, exactly as X43.3.5 specifies it: on `insufficient`, the
 * additional_calls are handed to the SAME runner path as plan calls, and when
 * they drain, control RETURNS to the reasoning seat with the enlarged outcome
 * set. Only its own `sufficient` verdict, a `clarify`, a `waiting` park, or
 * budget exhaustion ends it.
 *
 * There is deliberately NO iteration cap (X43.3.7): "MAX_REPLANS = 1 is
 * repealed on this path; no iteration cap exists — loops bound themselves by
 * spending the same 300k."
 */
export async function runReasoningLoop(
  seed: { seat: Seat; goal: string; outcomes: ExecutedCall[]; tokensSpent?: number },
  ports: LoopPorts,
): Promise<LoopResult> {
  const budget = ports.budget ?? TASK_TOKEN_BUDGET;
  const outcomes = [...seed.outcomes];
  const verdicts: SufficiencyOutcome[] = [];
  const addedCalls: AdditionalCall[] = [];
  let tokensSpent = seed.tokensSpent ?? 0;
  let pass = 0;

  for (;;) {
    // Budget is checked BEFORE reasoning: a REASON hop we cannot afford to
    // compose after is a hop that strands the desk with nothing.
    if (tokensSpent >= budget - COMPOSE_RESERVE_TOKENS) {
      return {
        verdicts, addedCalls, outcomes, exit: "budget_exhausted",
        exitNote:
          `token budget exhausted after ${pass} reasoning pass(es): ${tokensSpent.toLocaleString()} of ` +
          `${budget.toLocaleString()} spent, ${COMPOSE_RESERVE_TOKENS.toLocaleString()} reserved for composition. ` +
          `Composing from what is held — the exhaustion is named, not hidden, and the price of continuing is another pass.`,
        tokensSpent, passes: pass,
      };
    }

    pass++;
    const { verdict: raw, tokens } = await ports.reason({
      seat: seed.seat, goal: seed.goal, outcomes, pass, tokensSpent,
    });
    tokensSpent += tokens;
    const verdict = normalizeVerdict(raw);
    verdicts.push(verdict);
    if (ports.persist) {
      await ports.persist("sufficiency_verdict", { ...verdict, pass } as unknown as Record<string, unknown>);
    }

    if (verdict.verdict === "sufficient") {
      return { verdicts, addedCalls, outcomes, exit: "sufficient", exitNote: "the seat judged the goal served", tokensSpent, passes: pass };
    }
    if (verdict.verdict === "clarify") {
      return { verdicts, addedCalls, outcomes, exit: "clarify", exitNote: verdict.question ?? "one clarifying question", tokensSpent, passes: pass };
    }
    if (verdict.verdict === "waiting") {
      // X43.4b.3: the wait is a first-class loop state, not a failure. The turn
      // parks on the pending-marker machinery and re-enters on the gate's
      // completion or its progress beats.
      return {
        verdicts, addedCalls, outcomes, exit: "waiting",
        exitNote: verdict.progress ?? "a commissioned instrument is still running — the turn parks and re-enters when it lands",
        tokensSpent, passes: pass,
      };
    }

    // insufficient → execute what it asked for, then RETURN TO REASON
    const calls = verdict.additional_calls ?? [];
    if (calls.length === 0) {
      return {
        verdicts, addedCalls, outcomes, exit: "budget_exhausted",
        exitNote:
          "the seat judged the evidence insufficient but named no further call — there is nothing left to " +
          "commission, so the answer ships with the shortfall stated rather than looping on itself",
        tokensSpent, passes: pass,
      };
    }
    addedCalls.push(...calls);
    const fresh = await ports.execute(calls);
    outcomes.push(...fresh);
  }
}

/* ──────────────────── X43.4a — behavior verdicts ──────────────────── */

export interface BehaviorVerdict {
  vessel: string;
  behavior_hypothesis: string;
  evidence: { fact: string; source_outcome_id: string }[];
  why_believed: string;
  laycan: { can_make: "yes" | "risky" | "no"; math: string; ops_between: string; why: string };
  owner_lens: string;
  tier: "prime" | "possible" | "unlikely" | "struck";
  line: string;
}

export const BEHAVIOR_SCHEMA = {
  name: "behavior_verdict_batch",
  schema: {
    type: "object", additionalProperties: false, required: ["verdicts"],
    properties: {
      verdicts: {
        type: "array",
        items: {
          type: "object", additionalProperties: false,
          required: ["vessel", "behavior_hypothesis", "evidence", "why_believed", "laycan", "owner_lens", "tier", "line"],
          properties: {
            vessel: { type: "string" },
            behavior_hypothesis: { type: "string" },
            evidence: {
              type: "array",
              items: {
                type: "object", additionalProperties: false,
                required: ["fact", "source_outcome_id"],
                properties: { fact: { type: "string" }, source_outcome_id: { type: "string" } },
              },
            },
            why_believed: { type: "string" },
            laycan: {
              type: "object", additionalProperties: false,
              required: ["can_make", "math", "ops_between", "why"],
              properties: {
                can_make: { type: "string", enum: ["yes", "risky", "no"] },
                math: { type: "string" }, ops_between: { type: "string" }, why: { type: "string" },
              },
            },
            owner_lens: { type: "string" },
            tier: { type: "string", enum: ["prime", "possible", "unlikely", "struck"] },
            line: { type: "string" },
          },
        },
      },
    },
  },
} as const;

/** ~30–40 vessels per call (X43.4a) — batched like the sieve. */
export const BEHAVIOR_BATCH_SIZE = 35;

export function batchForVerdicts<T>(rows: T[], size = BEHAVIOR_BATCH_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

export interface ForgedDrop { vessel: string; cited: string; reason: string }

/**
 * X43.4a — "a verdict whose `evidence` cites an outcome id that does not exist
 * is dropped as forged provenance — the same rule composition already enforces
 * on citations." A verdict with no evidence at all is equally unfounded.
 */
export function dropForgedVerdicts(
  verdicts: BehaviorVerdict[],
  knownOutcomeIds: Iterable<string>,
): { kept: BehaviorVerdict[]; dropped: ForgedDrop[] } {
  const known = new Set(knownOutcomeIds);
  const kept: BehaviorVerdict[] = [];
  const dropped: ForgedDrop[] = [];
  for (const v of verdicts) {
    if (!v.evidence?.length) {
      dropped.push({ vessel: v.vessel, cited: "(none)", reason: "the verdict cites NO evidence — an assertion, not a reading of the record" });
      continue;
    }
    const bad = v.evidence.find((e) => !known.has(e.source_outcome_id));
    if (bad) {
      dropped.push({
        vessel: v.vessel, cited: bad.source_outcome_id,
        reason: `cites outcome ${bad.source_outcome_id}, which does not exist in this turn — dropped as forged provenance (X43.4a)`,
      });
      continue;
    }
    kept.push(v);
  }
  return { kept, dropped };
}

/**
 * X43.4a authority bounds, enforced rather than requested: the verdict orders
 * and annotates WITHIN the ranked list. It may demote, strike and set the tier;
 * it may never promote a vessel past a failed hard gate, never alter an engine
 * number, and never add a vessel by assertion.
 */
export function applyVerdictAuthority<T extends { name: string; hard_gate_failed?: boolean; be_freight_usd_mt?: number | null }>(
  ranked: T[],
  verdicts: BehaviorVerdict[],
): { rows: (T & { verdict: BehaviorVerdict | null })[]; refusals: string[] } {
  const byVessel = new Map(verdicts.map((v) => [v.vessel.toLowerCase(), v]));
  const refusals: string[] = [];
  const rows = ranked.map((r) => {
    const v = byVessel.get(r.name.toLowerCase()) ?? null;
    if (v && r.hard_gate_failed && v.tier !== "struck") {
      refusals.push(
        `${r.name}: the verdict tiers her "${v.tier}" but she failed a hard engine gate — the promotion is REFUSED ` +
        `(X43.4a: a laycan-infeasible ETA stays infeasible); she keeps the engine's verdict and the reasoning rides as annotation`,
      );
      return { ...r, verdict: { ...v, tier: "struck" as const } };
    }
    return { ...r, verdict: v };
  });
  // a verdict naming a vessel that is not in the ranked set cannot add her
  for (const v of verdicts) {
    if (!ranked.some((r) => r.name.toLowerCase() === v.vessel.toLowerCase())) {
      refusals.push(
        `${v.vessel}: a verdict names a vessel absent from the ranked set — REFUSED (X43.6: the seat adds candidates ` +
        `only by commissioning instruments, never by assertion)`,
      );
    }
  }
  return { rows, refusals };
}
