/**
 * X51.3 — THE PATTERN LIBRARY: candidate geometry as named, composable skills.
 *
 * The defect this repeals: every resolution circled the LOAD PORT, whatever
 * the laycan said. For a mid-September stem that is the wrong geometry by
 * construction — hulls near the POL today will not wait three weeks, and the
 * ones that CAN serve it are laden right now, discharging somewhere within
 * ballast reach. Circling the POL finds the first group and misses the second
 * entirely, then reports a thin market.
 *
 * Each pattern names its INSTRUMENTS, its BUDGET SHAPE and its KILL CRITERIA,
 * because a pattern the planner cannot cost is a pattern it cannot choose
 * against. The text is versioned like COPILOT_PROMPTS_VERSION — the planner's
 * geometry is prompt surface, and a silent edit to it is an uncontrolled
 * change to what the desk gets.
 *
 * The library is EXTENSIBLE BY REASONING: the planner may compose two
 * patterns (a forward laycan whose discharge basins are unresolved runs
 * discharge_inference first) and may state a geometry the library does not
 * name — it must then say so in `pattern` and justify it in the narration.
 */

/** Bump on ANY edit to the pattern text below. Persisted on every loop row. */
export const LOOP_PATTERNS_VERSION = "x55.4-2026-08-24";

export type PatternKey = "spot" | "forward_laycan" | "open_claims" | "discharge_inference";

export interface CandidatePattern {
  key: PatternKey;
  title: string;
  /** when this geometry is the right one */
  when: string;
  /** where the candidates ARE — the geometric claim itself */
  geometry: string;
  instruments: string[];
  budget_shape: string;
  kill_criteria: string;
}

export const PATTERNS: CandidatePattern[] = [
  {
    key: "spot",
    title: "spot / prompt dates — the POL isochrone",
    when:
      "the time remaining to the cancelling (in the ORDER block, computed from her own dates) is on the order of the " +
      "sea-time a ballaster needs to reach the range. The question is physical: who can BE at the load port in time. " +
      "Judge it against the trade's own voyage lengths, never against a fixed number of days.",
    geometry:
      "the X49 budget isochrone around the POL — sea-routed reach through chokepoints with their time tolls, " +
      "NOT a great-circle radius. Ballast-ready hulls inside the working ring rank first; laden hulls count only " +
      "when free_at + ballast still lands before the cancelling.",
    instruments: [
      "reachability_readout (read the cone BEFORE buying geography)",
      "commission_sweep mode=monitoring (the working ring), census only when a laycan window is unserved",
      "board_read (the lane's persisted board — run_matching DRIVES the phases, each answer carrying `next`; X55.4)",
      "ais_repoll (trim/state ambiguity on named hulls only)",
    ],
    budget_shape:
      "front-loaded and small: one sweep of the working ring, then reads. A spot resolution that has bought " +
      "more than a census of the cone is buying the wrong thing — the answer is a geography question, not a history one.",
    kill_criteria:
      "a hull whose sea-routed ETA cannot make the cancelling is struck, not demoted — no amount of willingness " +
      "moves a ship faster. If the swept cone is complete and the normal cohort is still empty, suspect the band " +
      "and the statics answer rate (X44.9) before reporting a thin market.",
  },
  {
    key: "forward_laycan",
    title: "forward laycan — circle the DISCHARGE basins, not the POL",
    when:
      "the window opens far enough out that a hull sitting at the POL today will have fixed something else before it " +
      "opens — read the time remaining off the ORDER block and compare it to a typical voyage on this trade. This is " +
      "the pattern the old chain never had.",
    geometry:
      "hulls near the POL NOW ARE IRRELEVANT — they will not wait, and a board built from them is a board of ships " +
      "that will be fixed elsewhere before the laycan opens. The candidates are hulls currently LADEN whose " +
      "DISCHARGE destination sits within ballast reach of the POL and whose free_at + ballast-time lands INSIDE the " +
      "window. So the coverage circles go around the discharge basins the trade implies, and the ranking axis is " +
      "time-to-window, not distance-to-POL. Add the lane's scheduled liners and repeat traders from the basin book " +
      "(X44.7) — a hull that does this run every six weeks is a candidate on her pattern, before any position.",
    instruments: [
      "reachability_readout (the POL cone is still the REACH test — the ballast leg must fit inside it)",
      "sweep_basin on each discharge basin (basin-keyed, not order-keyed — X50.1 warm boards serve this)",
      "basin_fleet_read (the book of the usual suspects for the lane)",
      "vessel_history_window on the shortlist ONLY (does she actually run this lane)",
      "board_read (the persisted board the lane produces)",
      "tce_rank (rank by required freight at the liftable intake, never by distance)",
    ],
    budget_shape:
      "wider in geography, narrower in history: several basin sweeps (each cheap in monitoring mode) and history " +
      "bought only for hulls already inside the window. A 12-month history walk across the whole discharge basin " +
      "is the classic budget death — park it, shortlist first.",
    kill_criteria:
      "free_at + ballast-time past the cancelling kills the hull. An unresolved destination is NOT a kill — it is a " +
      "discharge_inference trigger. If the discharge basins produce nothing, the fallback is the basin book plus " +
      "declared opens, never a silent collapse back onto the POL circle.",
  },
  {
    key: "open_claims",
    title: "open-position claims — heard opens, validated by position",
    when:
      "the market has CIRCULATED opens for this window (declared_opens holds rows for the basin/class), or the desk " +
      "is working a lane it hears daily.",
    geometry:
      "start from the claim, not the geography: every declared open inside the window and class band, then validate " +
      "each against her actual position and destination. A claim that the track contradicts is a stale circular, " +
      "and saying so is worth more to the desk than another sweep.",
    instruments: [
      "tonnage_search (the claims themselves — own extracted positions ∪ released market tonnage ∪ AIS-inferred openings, each marked for how it was learned)",
      "ais_repoll (the validation: does her position agree with what she circulated)",
      "board_read (the same claims as the lane already scored them)",
      "vessel_history_window only where the claim and the track disagree",
    ],
    budget_shape:
      "nearly free — claims are already held. Spend only on validating the ones that would change the board.",
    kill_criteria:
      "a claim whose position validation fails is demoted with the contradiction stated, never silently dropped: " +
      "the desk may know why the circular still stands (X42.4 — validity runs to the last date + 3 days).",
  },
  {
    key: "discharge_inference",
    title: "discharge-area inference — reason the unloading areas the trade implies",
    when:
      "destinations are unresolved (dest_resolutions empty or AIS destination text is junk) and the forward pattern " +
      "needs discharge basins to circle.",
    geometry:
      "infer where this cargo class discharges from the trade itself — a Black Sea grain hull discharges Med, North " +
      "Africa or the Levant; an ECSA soybean hull discharges Far East. Circle THOSE basins and test the inference " +
      "against the fleet actually found there. The inference is a hypothesis with a stated basis, never a fact.",
    instruments: [
      "market_density (the base rate for each inferred basin)",
      "sweep_basin on the inferred basins",
      "vessel_history_window on a small sample to test the inference",
    ],
    budget_shape:
      "test cheap before buying wide: density read and one monitoring sweep per inferred basin, then widen only " +
      "into the basin that answers.",
    kill_criteria:
      "an inferred basin whose sweep returns no hulls of the class is dropped WITH THE INFERENCE NAMED — the desk " +
      "must see which guess failed, because a wrong discharge inference is the difference between a thin board and " +
      "a wrong board.",
  },
];

const byKey = new Map(PATTERNS.map((p) => [p.key, p]));

export function getPattern(key: string): CandidatePattern | null {
  return byKey.get(key as PatternKey) ?? null;
}

/** The library as the planner sees it — the skill text, versioned. */
export function patternLibraryText(): string {
  return PATTERNS.map((p) =>
    [
      `### ${p.key} — ${p.title}`,
      `WHEN: ${p.when}`,
      `GEOMETRY: ${p.geometry}`,
      `INSTRUMENTS: ${p.instruments.join("; ")}`,
      `BUDGET SHAPE: ${p.budget_shape}`,
      `KILL CRITERIA: ${p.kill_criteria}`,
    ].join("\n"),
  ).join("\n\n");
}

/**
 * The code-side OPENING SUGGESTION only (see `suggestPattern`) — never a rule
 * the seat is told to obey. X51.6 repeals hardcoded thresholds in the prompt:
 * the seat weights the portraits from the time remaining in the ORDER block,
 * against the trade's own voyage lengths. This number exists so that the first
 * geometry is right before the seat has read anything, and so that a wrong
 * default is VISIBLE on the loop row instead of implicit in a prompt.
 */
export const FORWARD_LAYCAN_DAYS = 10;

export interface LaycanShape {
  days_to_laycan: number | null;
  suggested: PatternKey;
  basis: string;
}

/**
 * The SUGGESTION the planner starts from — never a decision it cannot
 * override. The planner owns the geometry (X51.1: the plan is a hypothesis);
 * this exists so that the default is right when the model says nothing, and
 * so that a wrong default is visible in the loop row rather than implicit in
 * a prompt.
 */
export function suggestPattern(args: {
  laycan_from?: string | null;
  laycan_to?: string | null;
  now: Date;
  has_declared_opens?: boolean;
}): LaycanShape {
  const from = args.laycan_from ? Date.parse(args.laycan_from) : NaN;
  if (!Number.isFinite(from)) {
    return {
      days_to_laycan: null,
      suggested: args.has_declared_opens ? "open_claims" : "spot",
      basis:
        "no parseable laycan on the order — the geometry cannot be chosen from dates, so the cheapest honest start " +
        (args.has_declared_opens ? "is the heard opens" : "is the POL isochrone") +
        "; the planner must state the laycan it is working to",
    };
  }
  const days = Math.round((from - args.now.getTime()) / 86_400_000);
  if (days > FORWARD_LAYCAN_DAYS) {
    return {
      days_to_laycan: days,
      suggested: "forward_laycan",
      basis:
        `laycan opens in ${days} d (> ${FORWARD_LAYCAN_DAYS}) — hulls at the POL today are irrelevant; the candidates ` +
        "are laden hulls discharging within ballast reach whose free_at lands in the window",
    };
  }
  return {
    days_to_laycan: days,
    suggested: "spot",
    basis: `laycan opens in ${days} d (≤ ${FORWARD_LAYCAN_DAYS}) — the question is physical reach to the POL inside the window`,
  };
}
