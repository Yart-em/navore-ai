/**
 * Laytime & demurrage engine (SOW F11, F6): CP-terms DSL → deterministic
 * laytime calculation with a per-line audit trail.
 *
 * v1 scope is the beachhead's dominant CP forms (Gencon/Synacomex class):
 * SHINC / SHEX / SHEXFS / SATPM / FHINC rate basis, turn time, NOR tender
 * rules, interruption windows, once-on-demurrage. Anything outside that
 * grammar is a typed LaytimeError — the "unsupported clause → human" lane,
 * never a guessed number.
 */

export type CPForm = "gencon" | "synacomex";

/**
 * Rate basis — which calendar days count against the allowed time.
 *   shinc  — Sundays and holidays included (all calendar days count)
 *   shex   — Saturdays and Sundays excluded (alias of shex_eiu)
 *   shexfs — Fridays and Saturdays excluded
 *   satpm  — excluded from Saturday 12:00 to Monday 00:00
 *   fhinc  — Fridays and holidays included (all calendar days count)
 *
 * X7.2 the UU/EIU axis:
 *   shex_eiu — excluded EVEN IF USED (the historic shex behavior)
 *   shex_uu  — unless used: an excluded period COUNTS when the SoF shows work
 *              in it (commenced/completed or per-period work events, X6).
 *              Without ANY work evidence in the document the engine throws the
 *              unsupported-clause error — computing the EIU answer for a UU
 *              charter silently was the audit's bug; throwing is the fix.
 *
 * X7.1: bases with calendar walls (everything except shinc/fhinc) require
 * `port_tz` — an IANA zone. Weekend/SATPM/holiday walls are computed in PORT
 * LOCAL time; a UTC guess is the audited ±8–12h boundary error (~$8k/weekend
 * at $25k/day). Pass "UTC" explicitly for the legacy UTC lane.
 */
export type RateBasis = "shinc" | "shex" | "shexfs" | "satpm" | "fhinc" | "shex_eiu" | "shex_uu";

export interface CPTerms {
  form: CPForm;
  basis: RateBasis;
  /** Handling rate, mt per day (24 h). */
  rate_mt_day: number;
  /** Turn time after NOR before laytime starts, hours (Gencon default 12/24). */
  turn_time_hours: number;
  /** NOR tender timestamp (ISO). Required — laytime cannot start without it. */
  nor_tendered_at: string;
  /** Earliest laytime start (e.g. berth window). Defaults to nor_tendered_at. */
  nor_valid_from?: string;
  /** Weather working days: weather interruptions deduct from used time. */
  wwd?: boolean;
  /** Once on demurrage, all time counts (no further SHEX deductions). */
  once_on_demurrage?: boolean;
  /** Demurrage rate, $ per day (prorated per hour). */
  demurrage_per_day?: number;
  /** Despatch rate, $ per day (prorated per hour). */
  despatch_per_day?: number;
  /**
   * ISO alpha-2 country of the call — exact-calendar holidays (v2). On
   * SHEX-family bases, curated FIXED national holidays in the window also
   * deduct (holidays-2026.1). Movable feasts are never approximated.
   */
  port_country?: string;
  /** Desk-entered holidays, ISO dates ("2026-04-03") — the movable-feast lane. */
  custom_holidays?: string[];
  /**
   * X7.1: the port's IANA timezone ("Asia/Singapore") — required for bases
   * with calendar walls (shex/shex_eiu/shex_uu/shexfs/satpm); the SoF's
   * tz_name (X6.4) feeds it. "UTC" is the explicit legacy lane. Timestamps
   * without a zone are REJECTED as LaytimeError, never guessed.
   */
  port_tz?: string;
}

export type SoFEventType =
  | "nor_tendered"
  | "berthed"
  | "commenced"
  | "completed"
  | "interruption_start"
  | "interruption_end"
  | "docs_onboard"
  // X6.1: the full SoF document vocabulary flows through the engine's input.
  // The math computes on the seven above; the rest ride along and are called
  // out in the claim audit (their deduction grammar lands with X7.2's UU).
  | "shifting"
  | "anchored"
  | "anchor_aweigh"
  | "pilot_on"
  | "pilot_off"
  | "hoses_connected"
  | "hoses_disconnected"
  | "draft_survey"
  | "awaiting_cargo"
  | "awaiting_documents"
  | "awaiting_berth"
  | "rain_stop"
  | "other";

export interface SoFEvent {
  at: string; // ISO timestamp
  type: SoFEventType;
  note?: string;
  /** X6.2: which berth/port window this event belongs to (multi-berth SoFs). */
  berth_seq?: number | null;
}

export interface LaytimeInput {
  terms: CPTerms;
  cargo_qty_mt: number;
  events: SoFEvent[];
}

export interface Interruption {
  from: string;
  to: string;
  note?: string;
  /** Weather interruptions deduct only when terms.wwd; others always deduct. */
  kind: "weather" | "other";
}

export interface LaytimeResult {
  allowed_hours: number;
  used_hours: number;
  balance_hours: number; // allowed - used; negative = on demurrage
  laytime_from: string;
  laytime_to: string;
  excluded_hours: number;
  interruption_hours: number;
  demurrage_hours: number;
  despatch_hours: number;
  demurrage_usd: number | null;
  despatch_usd: number | null;
  /** Per-line audit trail — the calculation IS the claim. */
  audit: string[];
  /** X6.2: per-berth windows when the SoF carries berth_seq (visibility into
   *  the split — the headline math is unchanged; reversible accounting is X7.3). */
  per_berth?: { seq: number | null; berth_at: string; window_hours: number }[];
}

export class LaytimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaytimeError";
  }
}
