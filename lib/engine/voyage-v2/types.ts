/**
 * voyage-v2 — deterministic voyage & TC estimator (Voyage-Estimator-Spec §2–§3).
 *
 * Pure TS, isomorphic by construction (spec §4): the same module prices the
 * estimate server-side and recomputes the Estimate Card client-side. No I/O,
 * no clock, no randomness, no LLM — every number carries provenance.
 *
 * Numeric semantics are ported from the desk-parity prototype
 * (navore-web/tct.html, ENGINE "voyage-v2.1") and locked by the ALICIA golden
 * fixture (spec §5) and the property tests.
 */

export const ENGINE_VERSION = "voyage-v2.0";
export const MONTH_DAYS = 30.4375;

export type Provenance = "sourced" | "assumed" | "user";

/** Every input family is flagged; outputs repeat the flags (spec: no silent defaults). */
export interface Flagged<T> {
  value: T;
  source: Provenance;
  note?: string;
}

export type Seat = "charterer" | "owner" | "operator" | "broker";
export type TripType = "out" | "rv" | "back" | "period";
export type DeliveryBasis = "dop" | "aps";

export interface Meta {
  name: string;
  vessel: string;
  seat: Seat;
  trip: TripType;
  /** DOP: ballast on the charterer's account. APS: ballast moves to owners. */
  dely: DeliveryBasis;
  delyPort: string;
  redelPort: string;
}

/** §2.1 Vessel. */
export interface Vessel {
  dwt: number;
  draftDes: number;
  draftAllow: number;
  tpc: number;
  /** Grain cubic capacity, cubic feet. */
  grain: number;
  /** Stowage factor, cft per mt. */
  sf: number;
  constants: number;
  fw: number;
  rob: number;
  /**
   * Dock water density, t/m³ (spec §2.2 salinity/DWA). Default 1.025 (salt).
   * A brackish restricting port floats the vessel deeper, so the SAME draft
   * mark displaces less cargo — intake scales by density/1.025. Flagged
   * assumed whenever set below salt water.
   */
  waterDensity?: number;
  /**
   * Warranted maximum speed under the engine power limitation (EPL/SPL), kn
   * (spec S13, 2026 reality). A "full speed" above this is not attainable and
   * must not be estimated — the sweep caps at it and says so.
   */
  epl_kn_max?: number;
  /**
   * The CII rating band the vessel must stay inside this year (BIMCO CII
   * clauses let parties adjust speed for compliance). When the estimated
   * voyage would push the annual rating out of it, the estimate flags it.
   */
  cii_required_band?: "A" | "B" | "C" | "D" | "E";
}

/** Speed/consumption matrix: two quoted points per condition (§2.1, S13). */
export interface Matrix {
  balKnF: number;
  balKnE: number;
  balFoF: number;
  balFoE: number;
  ladKnF: number;
  ladKnE: number;
  ladFoF: number;
  ladFoE: number;
  portWorkFo: number;
  portIdleFo: number;
  lsgoSea: number;
  lsgoPort: number;
  /** Used when expAuto is false. */
  curveExp: number;
  /** true → fit the curve through both quoted points, never a naive cube. */
  expAuto: boolean;
}

export type Purpose = "dely" | "load" | "disch" | "bunker" | "canal" | "transit" | "redely";

/** §2.3 Itinerary row. */
export interface ItineraryRow {
  port: string;
  /** UN/LOCODE when known — lets S1 resolve distance/ECA from the routing engine. */
  unlocode?: string;
  purpose: Purpose;
  /** EU (MRV) port. */
  eu: boolean;
  /** ECA port. */
  ecaPort: boolean;
  /** Sea miles to this row from the previous one. 0/undefined → resolve via S1. */
  nm?: number;
  /** ECA miles inside nm. undefined → derive from S1 ECA zones. */
  eca?: number;
  /** Weather factor, %. */
  wf: number;
  qty: number;
  /** mt/day handling rate. */
  rate: number;
  /** Laytime terms factor (SHINC 1.0, SHEX 1.4, …) — §2.4. */
  terms: number;
  /** Turn time, hours. */
  turn: number;
  /** Extra days. */
  extra: number;
  /** Disbursements account, $. */
  da: number;
}

/** §2.5 Bunkers. */
export interface Bunkers {
  pFo: number;
  pMgo: number;
}

/** §2.6 Commercials. */
export interface Commercials {
  qty: number;
  basis: "per_mt" | "lumpsum";
  freight: number;
  lumpsum: number;
  addcom: number;
  brokerage: number;
  ftax: number;
}

/** §2.6 Hire & owner terms. */
export interface HireTerms {
  hire: number;
  bonus: number;
  acHire: number;
  cve: number;
  ilohc: number;
  surveys: number;
  insDay: number;
  wxr: number;
  misc: number;
  opexOwner: number;
  /** Owner's next-best employment as a gross daily equivalent (§2.6b). */
  altTce: number;
  bankDays: number;
  recvPct: number;
}

/** §2.7 Transit & security — itemized, never bundled. */
export interface TransitSecurity {
  canal: number;
  warAp: number;
  crewWar: number;
  guards: number;
  otherSec: number;
}

/** §2.8 Emissions & regulation (2026). */
export interface Emissions {
  eua: number;
  eurUsd: number;
  uplift: number;
  ghgi: number;
  ghgTarget: number;
  /** Share of the FuelEU obligation covered by pooling/banking, %. */
  fuelEuPool: number;
}

export interface EstimateInput {
  meta: Meta;
  v: Vessel;
  m: Matrix;
  rows: ItineraryRow[];
  b: Bunkers;
  c: Commercials;
  t: HireTerms;
  x: TransitSecurity;
  e: Emissions;
  /**
   * Currency of ALL monetary inputs (SOW F6 FX): defaults to USD. When not
   * USD, the estimate computes in that currency and reports USD equivalents
   * of the headlines converted with a dated, sourced rate (never assumed).
   */
  fx_ccy?: string;
  /** Per-field-family provenance (spec §2: every field flagged). */
  flags?: Record<string, Flagged<unknown>>;
}

// ---------------------------------------------------------------------------

export interface SpeedPair {
  balKn: number;
  balFo: number;
  ladKn: number;
  ladFo: number;
}

export interface LegResult {
  i: number;
  d: number;
  dEca: number;
  pd: number;
  work: number;
  idle: number;
  laden: boolean;
  kn: number;
  fo: number;
  mgo: number;
  owner: boolean;
  portOwner: boolean;
  day: number;
}

export interface RunResult {
  legs: LegResult[];
  seaD: number;
  portD: number;
  ownD: number;
  fo: number;
  mgo: number;
  ownFo: number;
  ownMgo: number;
  da: number;
  ownDa: number;
  co2: number;
  mj: number;
  workD: number;
  idleD: number;
  cargo: number;
  blDay: number;
  days: number;
}

/** Full P&L for one mode (S6–S12). */
export interface PriceResult {
  /** the cargo the per-mt lines are earned on: min(requested, intake max) —
   *  the ELIAS over-intake case (requested 30,000, lifted 25,346) priced its
   *  breakeven on the REQUESTED figure and understated it $26.52 vs $31.39 */
  loadedQty: number;
  days: number;
  seaD: number;
  portD: number;
  ownD: number;
  fo: number;
  mgo: number;
  bunkers: number;
  das: number;
  transit: number;
  security: number;
  ets: number;
  fueleu: number;
  co2: number;
  opex: number;
  voyage: number;
  gross: number;
  commPct: number;
  net: number;
  hireGross: number;
  hire: number;
  result: number;
  tce: number;
  perDay: number;
  allIn: number;
  /** Charterer breakeven: max hire worth paying (§2.6b). null when the hire commission leaves nothing to divide by. */
  beHire: number | null;
  beFreight: number;
  ownBallast: number;
  ownDays: number;
  ownEarn: number;
  ownNet: number;
  ownTce: number;
  /** Owner breakeven: min hire acceptable vs next-best employment (§2.6b). */
  minHire: number | null;
  window: number | null;
}

export interface ModeResults {
  F: PriceResult;
  E: PriceResult;
  best: "F" | "E";
}

export interface IntakeResult {
  max: number;
  avail: number;
  vol: number;
  dwtAtDraft: number;
  binding: string;
  /** Cargo quantity the inquiry asks for (spec §2.2: cap = min(dwt, vol, requested)). */
  requested: number;
  /** True when the inquiry asks for more than the vessel can lift — flagged, never silently loaded. */
  over_intake: boolean;
  water_density: number;
  density_note: string | null;
}

export interface SweepPoint {
  kn: number;
  result: number;
  tce: number;
  days: number;
}

export interface CashPoint {
  d: number;
  v: number;
}

export interface CashResult {
  pts: CashPoint[];
  peak: number;
  peakD: number;
  end: number;
}
