/**
 * X23 — Willingness as the PRIMARY axis (2026-07-29/30). The finding that
 * reorders the product: 924 cargo vessels 3,000–17,000 dwt swept across the
 * Mediterranean, Black Sea and Marmara; **35 of 924 (3.8%) called a Ukrainian
 * port in twelve months — every one of them a Danube river port.** For this
 * segment the Ukrainian trade IS the river, willingness is the scarce
 * commodity, and the shortlist splits into two cohorts before any other
 * consideration: Cohort A = willing (proven + operator-inherited), Cohort B =
 * the rest — separate outreach populations, not two ends of one list.
 *
 * Scoring per X23.2 (as tuned live): condition leads, position modifies,
 * willingness and trajectory add, ballast heading AWAY is struck.
 */

export type WCondition =
  | "idle_ballast"        // C1: idle and in ballast — actively looking
  | "laden_or_discharging"// C2: full or working — where she goes matters more
  | "idle_not_ballast"    // C3a: idle, draught says laden/none
  | "indeterminate"       // C3b: draught between the rails (X14.2a)
  | "unknown";            // C4: no state evidence

export type WPosition = "danube_system" | "black_sea_marmara" | "near_med" | "far";

export type WTrajectory =
  | "ua_river_bound"        // AIS destination is a UA river port (+80)
  | "danube_system_bound"   // the Danube system incl. Sulina roads (+60)
  | "black_sea_bound"       // Black Sea / Marmara (+35)
  | "to_order"              // X14.2b self-declared open (+45)
  | "ballast_closing"       // in ballast, no readable destination (+25)
  | "ballast_away"          // in ballast, destination clearly elsewhere (STRUCK)
  | "none";

export interface WillingnessInput {
  condition: WCondition;
  position: WPosition;
  /** most recent UA Danube-system call on record, or null (never called) */
  lastUaCallAt: string | null;
  trajectory: WTrajectory;
  /** company IMO (exact entity key) or operator name (fallback), when known */
  operatorKey: string | null;
  /** the operator has at least one PROVEN UA caller in the universe (X23.3) */
  operatorHasProvenCaller: boolean;
  now: Date;
}

export interface WillingnessScore {
  score: number;
  cohort: "A" | "B";
  /** a UA Danube call on record — willingness proven by her own history */
  proven: boolean;
  /** +60 from the operator's proven sister (X23.3, company decision) */
  inherited: boolean;
  /** ballast heading away — excluded from the ranking entirely */
  struck: boolean;
  breakdown: { condition: number; position: number; willingness: number; trajectory: number; inheritance: number };
}

const CONDITION_SCORE: Record<WCondition, number> = {
  idle_ballast: 100,          // C1 — deliberately above trajectory
  laden_or_discharging: 40,   // C2
  idle_not_ballast: 40,       // C3a
  indeterminate: 22,          // C3b
  unknown: 20,                // C4 (30 docked / 20 at sea — conservative single rung)
};

const POSITION_SCORE: Record<WPosition, number> = {
  danube_system: 60,          // P1 — the trade IS the river
  black_sea_marmara: 18,      // P2
  near_med: 10,               // P3
  far: 3,                     // P4
};

const TRAJECTORY_SCORE: Record<Exclude<WTrajectory, "ballast_away" | "none">, number> = {
  ua_river_bound: 80,
  danube_system_bound: 60,
  black_sea_bound: 35,
  to_order: 45,
  ballast_closing: 25,
};

/** ≤30 d and ≤180 d bonuses — recency is worth more than breadth (X23's own
 *  finding: 23 callers in months 1–6, 12 in months 7–12, the rate halves). */
export const UA_RECENCY_30D = 100;
export const UA_RECENCY_180D = 60;
/** X23.3: a war-risk call is a COMPANY decision — sisters inherit the proof. */
export const OPERATOR_INHERIT_BONUS = 60;

/** Floored at 0: a FUTURE date (clock skew, a bad vendor timestamp) is an
 *  error, not a fresher call — it must never earn the top bonus. */
const daysSince = (iso: string, now: Date): number => {
  const d = (now.getTime() - Date.parse(iso)) / 86_400_000;
  // a FUTURE date is skew, not freshness — beyond every tier, never the top one
  return d < 0 ? Infinity : d;
};

export function scoreWillingness(v: WillingnessInput): WillingnessScore {
  if (v.trajectory === "ballast_away") {
    return {
      score: 0, cohort: "B", proven: false, inherited: false, struck: true,
      breakdown: { condition: 0, position: 0, willingness: 0, trajectory: 0, inheritance: 0 },
    };
  }

  const condition = CONDITION_SCORE[v.condition];
  const position = POSITION_SCORE[v.position];
  let willingness = 0;
  // X23's own finding: month-7-to-12 finds are 200–350 days old and may have
  // LEFT the trade — a call older than the +60 window is history, not
  // willingness. Cohort A membership expires with the bonus.
  const proven = v.lastUaCallAt != null && daysSince(v.lastUaCallAt, v.now) <= 180;
  if (v.lastUaCallAt != null) {
    const d = daysSince(v.lastUaCallAt, v.now);
    willingness = d <= 30 ? UA_RECENCY_30D : d <= 180 ? UA_RECENCY_180D : 0;
  }
  const trajectory = v.trajectory === "none" ? 0 : TRAJECTORY_SCORE[v.trajectory as Exclude<WTrajectory, "ballast_away" | "none">] ?? 0;
  const inherited = !proven && v.operatorHasProvenCaller;
  const inheritance = inherited ? OPERATOR_INHERIT_BONUS : 0;

  return {
    score: condition + position + willingness + trajectory + inheritance,
    cohort: proven || inherited ? "A" : "B",
    proven,
    inherited,
    struck: false,
    breakdown: { condition, position, willingness, trajectory, inheritance },
  };
}

/**
 * X23.4 — the shape to preserve: ranks 201+ contain ZERO willing vessels.
 * The display never looks past rank 200 for a willing vessel — a hard
 * operational fact, not a suggestion.
 */
export const WILLINGNESS_DISPLAY_CAP = 200;
