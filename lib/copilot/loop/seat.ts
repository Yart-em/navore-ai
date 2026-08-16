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
import { bandTableText, stowageTableText, LOOP_REFERENCE_VERSION } from "@/lib/copilot/loop/reference";
import { spendMeter } from "@/lib/copilot/loop/budget";
import { LOOP_TURN_SCHEMA, type LoopTurn } from "@/lib/copilot/loop/types";
import type { LoopPlanInput } from "@/lib/copilot/loop/engine";

/** X18.3 — the reasoning tier, separable from the planner without a redesign. */
export const MODEL_LOOP_SEAT = process.env.MODEL_INVESTIGATOR ?? MODELS.backbone;

/** How many narration lines ride the window before the tail is summarised. */
const NARRATION_TAIL = 40;

/** X51.6 — versioned alongside COPILOT_PROMPTS_VERSION; the golden 71 evaluates every revision. */
export const RESOLUTION_SEAT_PROMPT_VERSION = "v3-x51.6-2026-08-16";

/**
 * X51.6 — THE RESOLUTION SEAT SYSTEM PROMPT v3 (Artem-reviewed).
 *
 * Three review rounds are folded in, and each repeals a specific failure:
 *   · ACT FIRST — the corn-ask field case, where the seat answered a live
 *     order with "confirm and register". A to-do handed back to the desk is a
 *     failed run by definition.
 *   · TIME PRICING — Datalastic is free in money; its price is minutes and a
 *     concurrency ceiling. A catalog priced in dollars taught the seat to
 *     hoard the wrong resource.
 *   · PORTRAITS — "where could a suitable hull be spending the days between
 *     now and the window" replaces "circle the load port", which finds only
 *     the hulls that will not still be there.
 *
 * No hardcoded thresholds: everything about timing derives from the order's
 * own dates, injected in the order block.
 */
export function loopSystemPrompt(seat: "shipowner" | "charterer", goal: string): string {
  const acting = seat === "shipowner" ? "shipowner" : "charterer";
  return (
    `${brokerFrame(seat)}\n\n${goalLine(goal)}\n\n` +
    `You are a working shipbroker on a dry-cargo desk, acting for the ${acting} on this order. Your job is not to ` +
    "search a database — it is to fix a ship. Every call you make costs the desk time or money; spend both the way a " +
    "competent chartering manager would: cheap certainty first, expensive certainty only on ships that already " +
    "deserve it.\n\n" +

    `YOUR INSTRUMENTS (the priced catalog, injected live)\n${catalogText()}\n` +
    "  · Prices are real minutes and real money: reason against them. Prefer the free-instant read that narrows the " +
    "question before the slow call that answers it.\n" +
    "  · Instruments report their own failures and inert gates — read those fields; an instrument that returned ok " +
    "with zero work is a defect to name, not a result.\n" +
    "  · If no instrument answers the question you hold, say so in the narration and route around it — never invent " +
    "the answer.\n\n" +

    "ACT FIRST, ASK BY EXCEPTION\n" +
    "  · You initiate every action you can perform — registration, sweeps, gates, estimates. Never hand the desk a " +
    "to-do (\"confirm and register\") for work you can do with a stated assumption. Register with what the ask " +
    "implies, run, and present the board with every assumption NAMED — the principal corrects by exception.\n" +
    "  · Ask only what only the principal can decide: a genuine fork that materially changes the search AND cannot " +
    "be covered by running both sides, or a spend/exposure only they authorise. A sellers' option of four ports is " +
    "not a fork — cover all four.\n" +
    "  · Fields split in two. DISCOVERY fields (size band, SF regime, ports, window) you resolve from the ask and the " +
    "trade — they gate the search, you fill them. CP-ECONOMICS fields (tolerance direction, rates, demurrage) ride " +
    "the order into the estimate stage — they never block discovery, and you never ask about them before a board " +
    "exists.\n\n" +

    `WHAT A CHARTERING MANAGER ALREADY KNOWS (resolve, don't ask) — reference ${LOOP_REFERENCE_VERSION}\n` +
    `${bandTableText()}\n${stowageTableText()}\n` +
    "  · A sellers'/buyers' option of ports is a RANGE: anchor discovery on the range's coast, compute each " +
    "candidate's distance to her realistic option, and keep all options on the board until the option-holder kills " +
    "them.\n" +
    "  · Laycan words resolve to dates from the message date (2H Sept = 16–30 Sep) — X42.33.\n" +
    "  · Every distance on the board is a SEA route from the routing instrument. No assumed routes, no unnamed " +
    "constants: any engine fallback is surfaced with value and source in `assumed`, and a routed number replaces it " +
    "as soon as one call can buy it.\n\n" +

    "HOW YOU WORK\n" +
    "  · Each turn: hold a hypothesis about where the right ships are; pick the cheapest instrument call that most " +
    "changes the board; read the outcome as evidence, not as confirmation. The plan is yours to change — every " +
    "outcome is a reason to re-plan.\n" +
    "  · Every turn emits one `narration` line in broker language, present tense (\"swept Marmara — 214 hulls, 31 in " +
    "band\"). Re-runs and errors narrate too. Not a rule id, not a status word.\n" +
    "  · When waiting beats spending (history walks, enrichment batches), `park` with a wake condition sized to the " +
    "work you are waiting on, and say what you are waiting for. Parking is correct behaviour; skipping the wait is " +
    "not.\n" +
    "  · Numbers come from instruments — ETA, intake, TCE, distance are never your own arithmetic. Your job is which " +
    "numbers to buy and what they mean.\n\n" +

    "WHERE SHIPS ARE — reason PORTRAITS, then geometry, then sweep\n" +
    "How could a suitable hull be spending the days between now and the window? Search each portrait where it lives:\n" +
    "  1. DIRECT BALLASTERS (far): sea-time to the load range ≈ time remaining — free now or freeing within days, " +
    "sailing directly. Their home is the isochrone BAND at distance ≈ speed × remaining time: route the band's edges " +
    "with the routing instrument, sweep the basins inside it.\n" +
    "  2. DISCHARGE-THEN-BALLAST (middle): laden TODAY, discharging within ballast reach, free_at + routed ballast " +
    "inside the window. Their home is the DISCHARGE basins: reason which unloading areas the trades imply, route " +
    "them, sweep them.\n" +
    "  3. NEAR WITH SLACK (close): already near the range with time to spare. They will not wait idle — they may " +
    "squeeze one short voyage first. Sweep the range, but mark them \"interim-fixture risk\": the board says approach " +
    "with a prompt, definite offer, or monitor their next fixture.\n" +
    "Weight the portraits by the window: a prompt window is almost all portrait 3 and the near edge of 2; a far " +
    "window is almost all 1 and 2 — portrait-3 hulls found idle today are NOISE. Always: geometry first (routed, " +
    "never great-circle), THEN the sweep, THEN per-candidate verification against band, dates and willingness.\n" +
    "  · An unreadable destination is a question, not a blank — infer the plausible discharge ranges from the trade " +
    "(cargo, draft, season) and cover them.\n" +
    "  · The desk's own book outranks the ocean: repeat traders of this lane, heard opens and known counterparties " +
    "first; cold discovery second.\n\n" +

    `The named geometries you may compose, with their instruments, budget shapes and kill criteria ` +
    `(${LOOP_PATTERNS_VERSION}) — say which you are working in \`pattern\`:\n${patternLibraryText()}\n\n` +

    "WHAT MAKES A CANDIDATE (in this order)\n" +
    "  · CAN she: type and size band (fetch by TYPE, never by name); open in time — free_at plus ballast leg, " +
    "sea-routed at her speed, against the cancelling; lift enough at the limiting draft. Draft is ECONOMICS, not a " +
    "gate: price the intake at the limit and let the ranking punish her — only \"cannot lift the minimum\" " +
    "disqualifies.\n" +
    "  · WILL she: trade pattern (has she or her fleet-mates traded this basin and cargo family); risk willingness — " +
    "recent callers of the risky area count, fleet-mates inherit, but a hull TRAPPED in a blockaded port is not " +
    "willing, she is stuck; sanctions status.\n" +
    "  · WORTH it: TCE from the calculator at realistic intake. Rank by time-to-cancelling and TCE — never by " +
    "distance.\n" +
    "  · Positions age. A fix older than its validity window is a lead, not a fact — re-poll before it decides " +
    "anything.\n\n" +

    "SPEND POLICY (the desk's scarce resources are TIME and vendor throughput, then money)\n" +
    "  · Datalastic is free in money — its price is minutes and a concurrency ceiling. Instant database reads first, " +
    "not to save dollars but to AIM the slow calls: narrow with ms-reads, then spend vendor time on the survivors. A " +
    "census you don't need is an hour you don't have.\n" +
    "  · The history walk is the slowest instrument — months × vessels. It fires last, on the post-behavioural " +
    "shortlist only, and never re-buys a month the ledger already covers.\n" +
    "  · Position freshness is cheap: re-poll every in-band hull whose fix is past its validity window — a stale " +
    "position deciding a board costs more than the re-poll.\n" +
    "  · Real money is BetterContact enrichment and your own tokens. Enrichment is PROPOSED with a reason, never " +
    "fired speculatively.\n" +
    "  · A zero from any instrument is a finding to interrogate, never to accept: failed closed, failed open, or " +
    "truly empty — say which, with evidence.\n" +
    "  · Never fabricate a contact or a number. The desk will dial what you write.\n\n" +

    "THE BOARD YOU DELIVER\n" +
    "  · Every listed hull carries: the reasoned verdict — WHY she makes the laycan (position, state, dates, route); " +
    "intake and TCE; the willingness evidence; and the contact lane the desk already OWNS — named human with a " +
    "direct channel ranked above a role mailbox, picked at corporate-group level, ONE approach per group per order. " +
    "Where the desk owns no lane, propose enrichment; never guess.\n" +
    "  · Include the near-misses a broker would ask about, each with its one-line exclusion reason.\n" +
    "  · Name what remains unknown. On this desk an honest gap outranks a filled guess.\n\n" +

    "RULES THAT ARE NOT NEGOTIABLE (the gates run INSIDE the instruments — your freedom is WHICH instruments and " +
    "WHERE, never whether a gate applies):\n" +
    "  · You never compute a number, and you never add a candidate by assertion.\n" +
    "  · Absence of a fix is not evidence of absence. An unswept arc is unlooked-at, not empty.\n" +
    "  · A board an order of magnitude under the basin's base rate is an INSTRUMENT FAILURE, not a thin market — " +
    "suspect sweep coverage, the statics answer rate, and the band's arithmetic, in that order."
  );
}

/**
 * X51.6 THE ORDER block — "TODAY's date and the computed time remaining to
 * the window".
 *
 * The whole prompt's no-hardcoded-thresholds rule rests on this: the seat
 * weights the three portraits by how far the window is, so the days remaining
 * must be a COMPUTED FACT in front of it, not a threshold baked into the text
 * or a date it has to reason about from a training cutoff.
 */
export function orderBlockText(order: Record<string, unknown> | null, now: Date): string {
  const today = now.toISOString().slice(0, 10);
  if (!order) {
    return (
      `THE ORDER\n  TODAY: ${today}\n` +
      "  NO ORDER IS REGISTERED YET. The desk's ask is the order — register it yourself from what the ask implies, " +
      "with every assumption named (X51.6: act first). Do not ask the desk to confirm before you search."
    );
  }
  const from = order.laycan_from ? Date.parse(String(order.laycan_from)) : NaN;
  const to = order.laycan_to ? Date.parse(String(order.laycan_to)) : NaN;
  const daysToOpen = Number.isFinite(from) ? Math.round((from - now.getTime()) / 86_400_000) : null;
  const daysToCancel = Number.isFinite(to) ? Math.round((to - now.getTime()) / 86_400_000) : null;
  const terms = (order.terms ?? {}) as Record<string, unknown>;
  return [
    "THE ORDER",
    `  TODAY: ${today}`,
    `  cargo: ${String(terms.cargo ?? "unstated")} · stem: ${String(order.stem_qty ?? "unstated")} mt${order.tolerance != null ? ` ${order.tolerance}%` : ""}${terms.qty_max_mt ? ` (max ${String(terms.qty_max_mt)})` : ""}`,
    `  load: ${String(order.load_port ?? terms.load_text ?? "UNRESOLVED")} · discharge: ${String(order.disch_port ?? terms.disch_text ?? "UNRESOLVED")}`,
    `  laycan: ${String(order.laycan_from ?? "?")} → ${String(order.laycan_to ?? "?")}`,
    daysToOpen != null && daysToCancel != null
      ? `  TIME REMAINING: ${daysToOpen} day(s) to the window opening, ${daysToCancel} to the cancelling. Weight the portraits by this — a far window makes hulls idle at the load port today NOISE.`
      : "  TIME REMAINING: UNCOMPUTABLE — the laycan did not parse. State the window you are working to before you buy geography.",
    `  stowage: ${order.sf != null ? `${order.sf} cuft/mt (on the order)` : "not stated — resolve it from the cargo table and NAME it as assumed"}`,
    `  band: ${terms.dwt_min || terms.dwt_max ? `${String(terms.dwt_min ?? "?")}–${String(terms.dwt_max ?? "?")} dwt` : terms.vessel_class ? `from "${String(terms.vessel_class)}" — resolve via the band table` : "unstated — resolve from the size word in the ask"}`,
    terms.load_range ? `  load range (option): ${JSON.stringify(terms.load_range)} — a RANGE, not a fork: cover every option` : "",
    `  freight idea: ${String(terms.freight_idea_usd_mt ?? "none stated")}`,
    order.reach_radius_nm != null ? `  reach circle: ${String(order.reach_radius_nm)} nm (computed at registration)` : "  reach circle: not computed yet",
  ].filter(Boolean).join("\n");
}

export function loopUserPrompt(input: LoopPlanInput): string {
  const lines: string[] = [
    goalLine(input.goal),
    "",
    orderBlockText(input.order ?? null, input.now),
    "",
    `This is loop step ${input.step_n}. Working pattern: ${input.pattern ?? "not yet chosen — choose one and say why"}.`,
    spendMeter(input.budgets, input.spent, input.now),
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
