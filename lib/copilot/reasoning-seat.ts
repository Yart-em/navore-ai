/**
 * X43.3 step 3 — THE PRODUCTION REASONING SEAT.
 *
 * `reasoning-loop.ts` owns the mechanics and takes its ports injected, so the
 * contract is testable without a model. This module is the other half: the
 * real `reason` port, built on MODEL_INVESTIGATOR (X18.3 — default the K3
 * backbone slug, env-separable when a dedicated reasoning tier earns its
 * cost), plus the behavior_verdict batcher.
 *
 * What makes this the seat rather than another narrator: it receives the
 * ACTUAL result payloads. The audit's blind-replan defect was a re-plan fed
 * `{capability, status, note}` — the model could see that something failed
 * but never what anything SAID. Here the candidate tables, drop lists, sweep
 * coverage and pool counts go into the prompt.
 *
 * The seat never computes a number (X43.6). It reads engine output, judges,
 * and names what else to fetch.
 */
import { MODELS } from "@/lib/openrouter";
import { chatJsonBackbone } from "@/lib/llm/backbone";
import {
  brokerFrame, goalLine, normalizeVerdict, SUFFICIENCY_SCHEMA, BEHAVIOR_SCHEMA,
  batchForVerdicts, dropForgedVerdicts,
  type ExecutedCall, type ReasonInput, type SufficiencyOutcome, type BehaviorVerdict, type Seat,
} from "@/lib/copilot/reasoning-loop";

/** X18.3: the reasoning tier, separable from the planner without a redesign. */
export const MODEL_INVESTIGATOR = process.env.MODEL_INVESTIGATOR ?? MODELS.backbone;

/** How much of one payload the seat sees inline before it must read the outcome. */
const INLINE_PAYLOAD_CHARS = 6_000;
/**
 * …and a row ceiling, because the two limits catch different things. A
 * character budget alone let 200 slim candidate rows through whole (they
 * serialize to ~4.6k) while truncating a 12-row table of fat ones — exactly
 * backwards for context safety, and the QA caught it. Row count is what
 * actually grows without bound here.
 */
const INLINE_PAYLOAD_ROWS = 12;

/**
 * Compaction that keeps the SHAPE and the head of every table — never a
 * status line. A truncated table says so and names its full length, so the
 * seat knows to ask for the outcome rather than reasoning over a stub.
 */
export function compactPayload(p: Record<string, unknown> | null): string {
  if (!p) return "(no payload — the call produced nothing)";
  const json = JSON.stringify(p, null, 1);
  const longTable = Object.values(p).some((v) => Array.isArray(v) && v.length > INLINE_PAYLOAD_ROWS);
  if (json.length <= INLINE_PAYLOAD_CHARS && !longTable) return json;
  const shrunk: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) {
    if (Array.isArray(v) && v.length > INLINE_PAYLOAD_ROWS) {
      shrunk[k] = [
        ...v.slice(0, INLINE_PAYLOAD_ROWS),
        `…TRUNCATED: ${v.length} rows total, first ${INLINE_PAYLOAD_ROWS} shown — read the stage outcome for the rest`,
      ];
    } else shrunk[k] = v;
  }
  const s = JSON.stringify(shrunk, null, 1);
  return s.length <= INLINE_PAYLOAD_CHARS ? s : s.slice(0, INLINE_PAYLOAD_CHARS) + "\n…TRUNCATED";
}

export function reasonUserPrompt(input: ReasonInput): string {
  const lines: string[] = [
    goalLine(input.goal),
    "",
    `This is reasoning pass ${input.pass}. Everything gathered so far, with its ACTUAL results:`,
    "",
  ];
  for (const o of input.outcomes) {
    lines.push(`### ${o.capability}  [outcome_id: ${o.outcome_id}]`);
    lines.push(`args: ${JSON.stringify(o.args)}`);
    if (o.error) lines.push(`FAILED: ${o.error}`);
    lines.push(`summary: ${o.summary}`);
    lines.push(`payload: ${compactPayload(o.payload)}`);
    lines.push("");
  }
  lines.push(
    "Judge whether the GOAL is served. Sufficiency is THREE-DIMENSIONAL and each test is separate:",
    "  COUNT        — do we hold enough workable candidates IN THE NORMAL COHORT (parcel-fit: deadweight",
    "                 within ~110% of her intake at the load limit)? Part-loaders are the EDGE cohort:",
    "                 they count toward sufficiency ONLY after the desk agrees to widen — propose the",
    "                 widening as an explicit question, never blend the cohorts silently. An empty normal",
    "                 cohort on a coaster basin is an INSTRUMENT smell (unsized fleet), not a market fact.",
    "  COVERAGE     — is every laycan window served? An unserved window is a GEOGRAPHIC-EXPANSION trigger",
    "                 (new circles within the cone, proposed with their price) — never 're-poll later'.",
    "  PLAUSIBILITY — is this board BELIEVABLE for this market? Call `market_density` for the basin's base",
    "                 rate. A count an order of magnitude under the prior is NOT a thin market: it is an",
    "                 INSTRUMENT FAILURE. Suspect, in order: sweep coverage (was the circle actually",
    "                 tiled?), the statics answer rate (how many hulls came back unsized?), and the band's",
    "                 own arithmetic (did it cap a floor-with-open-ceiling cargo, or use the wrong",
    "                 constants?). Name the instrument you doubt and commission the check.",
    "",
    "If insufficient, name the exact capability calls that would fix it, each with why and est_price.",
    "Same-instrument rework (different args, a narrower window) is considered BEFORE substitution.",
    "A spent budget is a fact to report with the price of continuing — never a wall to obey silently.",
    "If a commissioned instrument is still running, answer `waiting` and give the progress line.",
    "You may not compute a freight, a TCE, a distance or an ETA — request them.",
  );
  return lines.join("\n");
}

/** The real REASON port. */
export function makeReasonPort(opts: {
  catalogText: string;
  onUsage?: (t: number) => void;
  /** Trace capture for the audit door (turn-trace): the EXACT prompts and the
   *  raw model verdict per hop. Telemetry deliberately never stores content
   *  (model/latency/tokens only), so this is the one place the desk can see
   *  what the evaluator was actually asked and actually answered. */
  onTrace?: (e: { pass: number; system: string; user: string; raw_verdict: unknown; tokens: number }) => void;
}) {
  return async (input: ReasonInput): Promise<{ verdict: SufficiencyOutcome; tokens: number }> => {
    const system =
      `${brokerFrame(input.seat)}\n\n` +
      `${goalLine(input.goal)}\n\n` +
      "You are the reasoning seat over a deterministic shipbroking stack. The engines below you own every " +
      "number; you read their actual output, judge whether the desk's goal is served, and decide what else " +
      "to commission. You never invent a candidate and never alter an engine figure.\n\n" +
      `The instruments you may commission, with their prices:\n${opts.catalogText}`;
    // X42.18a's ladder, which the seat NEVER had: it rode bare
    // MODEL_INVESTIGATOR and died unjudged on the night K3 degraded, while
    // the planner around it retried its way through. kimi, kimi on a fresh
    // provider roll, then the dead-man's qwen — burned tokens merge (X21.7).
    const r = await chatJsonBackbone<SufficiencyOutcome>({
      model: MODEL_INVESTIGATOR,
      system,
      user: reasonUserPrompt(input), // rebuilt identically in onTrace — pure function of input
      jsonSchema: SUFFICIENCY_SCHEMA as unknown as { name: string; schema: Record<string, unknown> },
      reasoning: { effort: "medium" },
    });
    const tokens = r.usage?.total_tokens ?? 0;
    opts.onUsage?.(tokens);
    opts.onTrace?.({ pass: input.pass, system, user: reasonUserPrompt(input), raw_verdict: r.data, tokens });
    return { verdict: normalizeVerdict(r.data), tokens };
  };
}

/**
 * X43.4a — the per-vessel verdicts, batched ~35/call like the sieve. Every
 * verdict must cite outcome ids that exist; forged provenance is dropped
 * before the desk ever sees the row.
 */
export async function produceBehaviorVerdicts(args: {
  seat: Seat;
  goal: string;
  rows: Record<string, unknown>[];
  outcomes: ExecutedCall[];
  onUsage?: (t: number) => void;
  onTrace?: (e: { batch: number; system: string; user: string; raw: unknown }) => void;
}): Promise<{ verdicts: BehaviorVerdict[]; dropped: { vessel: string; cited: string; reason: string }[] }> {
  const knownIds = args.outcomes.map((o) => o.outcome_id);
  const system =
    `${brokerFrame(args.seat)}\n\n${goalLine(args.goal)}\n\n` +
    "For each vessel, say what she is DOING and why you read the evidence that way — then judge the laycan " +
    "against the engine's own arithmetic, which you may cite but never change. Every evidence item must cite " +
    `an outcome id from this turn. Valid ids: ${knownIds.join(", ") || "(none)"}.\n` +
    "A verdict may demote, strike, or set the likely-open tier. It may NEVER promote a vessel past a failed " +
    "hard gate, and NEVER add a vessel that is not in the list you were given.\n" +
    "`line` is the one sentence the desk reads — broker logic, not a rule id " +
    "(\"struck: ballast west of Gibraltar, opening away from the basin, cannot serve 22–27 laycan\").";
  const all: BehaviorVerdict[] = [];
  let batchNo = 0;
  for (const batch of batchForVerdicts(args.rows)) {
    batchNo++;
    const r = await chatJsonBackbone<{ verdicts: BehaviorVerdict[] }>({
      model: MODEL_INVESTIGATOR,
      system,
      user:
        `Vessels to judge:\n${JSON.stringify(batch, null, 1)}\n\n` +
        `The evidence available, by outcome:\n${args.outcomes.map((o) => `[${o.outcome_id}] ${o.capability}: ${compactPayload(o.payload)}`).join("\n\n")}`,
      jsonSchema: BEHAVIOR_SCHEMA as unknown as { name: string; schema: Record<string, unknown> },
      reasoning: { effort: "medium" },
    });
    args.onUsage?.(r.usage?.total_tokens ?? 0);
    args.onTrace?.({
      batch: batchNo, system,
      user: `Vessels to judge:\n${JSON.stringify(batch, null, 1)}\n\n` +
        `The evidence available, by outcome:\n${args.outcomes.map((o) => `[${o.outcome_id}] ${o.capability}: ${compactPayload(o.payload)}`).join("\n\n")}`,
      raw: r.data,
    });
    all.push(...(r.data.verdicts ?? []));
  }
  const { kept, dropped } = dropForgedVerdicts(all, knownIds);
  return { verdicts: kept, dropped };
}
