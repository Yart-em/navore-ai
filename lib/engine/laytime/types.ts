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
 *   shex   — Saturdays and Sundays excluded
 *   shexfs — Fridays and Saturdays excluded
 *   satpm  — excluded from Saturday 12:00 to Monday 00:00
 *   fhinc  — Fridays and holidays included (all calendar days count)
 */
export type RateBasis = "shinc" | "shex" | "shexfs" | "satpm" | "fhinc";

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
}

export type SoFEventType =
  | "nor_tendered"
  | "berthed"
  | "commenced"
  | "completed"
  | "interruption_start"
  | "interruption_end"
  | "docs_onboard";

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
