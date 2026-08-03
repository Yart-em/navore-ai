/**
 * X40 — the tonnage lane's tunables. The doctrine (lib/ops/thresholds.ts):
 * every number has a reason, and the reason is written next to it. These are
 * seeded defaults — X40.10 says calibration comes from the desk's own fixture
 * history as the graph accumulates it; until then every one is QUOTABLE (the
 * lane echoes the config it ran with on every list).
 *
 * Nothing here is buried: the /ops pipeline tab renders this block verbatim.
 */

/** X40.1 — voyage constants (bunkers + fresh water + constants ON TOP of the
 *  cargo quantity). Short regional voyage ≈ 1,300 mt; ocean ≈ 1,680 mt. This
 *  is why 61,000 mt needs 63,000 dwt, not 61,000. */
export const CONSTANTS_REGIONAL_MT = 1300;
export const CONSTANTS_OCEAN_MT = 1680;
/** The regional/ocean split on the LADEN leg. Black Sea → Continent is
 *  regional (~1.5–2.5k nm); beyond this the voyage is ocean for constants
 *  purposes. A desk constant, not a physical law — surfaced, calibratable. */
export const OCEAN_VOYAGE_NM = 3000;
/** X40.1 — the upper bound is commercial, not physical: a stem much below a
 *  ship's capacity is a part cargo the owner will refuse. Cap at ~1.3× the
 *  required dwt and SAY so. */
export const UPPER_CAP_MULT = 1.3;
/** X40.1 — the stowage regime boundary (m³/mt). Bauxite (0.63–0.70) and
 *  clinker (~0.55) never cube out in a bulker: intake is pure deadweight.
 *  Grain (~1.2) cubes. Above this SF the volume binds and hold cubic is an
 *  explicit unknown the lane must name, never assume. */
export const SF_DEADWEIGHT_MAX_M3MT = 0.75;

/** X40.2 — vessel_find's stated page cap. A slice returning exactly this many
 *  rows is TRUNCATED, not complete, and the truncation is biased (fastest
 *  queries return first, which skews small). Re-slice finer, recurse, log. */
export const VENDOR_PAGE_CAP = 500;
/** The finest a dwt window may be sliced before residual truncation is
 *  admitted LOUDLY (never silently). */
export const MIN_DWT_WINDOW_MT = 1000;

/** X40.3 — trim reads from ABSOLUTE draught banded by size class, never a
 *  ratio against draught_max (103 of 213 ships reported current > "max" on
 *  3 Aug — the field is not the summer draft). Between the bands: claim
 *  nothing, the same doctrine as the coaster ratio rule. Outside the banded
 *  classes: claim nothing either. */
export const TRIM_BANDS = [
  { cls: "handy_supra_ultra", min_dwt: 40_000, max_dwt: 65_000, laden_ge_m: 11.5, ballast_le_m: 8.0 },
  { cls: "panamax_kamsarmax", min_dwt: 65_000, max_dwt: 85_000, laden_ge_m: 12.5, ballast_le_m: 8.5 },
] as const;

/** X40.4 — a laden ship's discharge allowance before she balls out to the
 *  next load port. 3 days is the desk norm for geared bulk tonnage on a
 *  regional discharge; calibratable per port once congestion feeds it. */
export const DISCHARGE_ALLOWANCE_D = 3;

/** X40.6 — the well's floor rules. slack = cancelling − free_at;
 *  require slack ≥ k × pending_operations. */
export const K_SLACK_PER_OP_D = 1;
/** τ_market: an open ship in an ACTIVE market fixes elsewhere in ~4 days.
 *  Longer in a dead one (index direction is the proxy). Ship-specific via
 *  the distress factor, never a market constant at read time. */
export const TAU_MARKET_D = 4;
/** Laycan opening within this many days is PROMPT (certainty dominates the
 *  well; OPEN outranks equal-cost pending-op ships). */
export const PROMPT_LAYCAN_D = 5;
/** Laycan opening beyond this is FORWARD: idle-now ships are flagged
 *  bridge_or_gone — their realistic path back is an intermediate fixture. */
export const FORWARD_LAYCAN_D = 7;
/** Forward lists name their re-sweep dates instead of presenting a stale
 *  snapshot as final: T−5 and T−2 before laycan opening. */
export const RESWEEP_OFFSETS_D = [5, 2] as const;

/** X40.10 — the motivation signals. Each is a dated claim on the
 *  company/vessel, quotable per ship (signal, source, date). */
export const DISTRESS_IDLE_PER_D_USD = 400; // stopped + ballast trim at/near a load area, per observed day
export const DISTRESS_IDLE_CAP_D = 7;
export const FOR_ORDERS_DISCOUNT_USD = 1000; // destination FOR ORDERS / blank — an advertisement of openness
export const AGE_FACTORS = [
  { from_year: 2015, factor: 1.0 },
  { from_year: 2005, factor: 0.9 },
  { from_year: 0, factor: 0.78 },
] as const;
/** Index direction scales the discounts: a falling index widens them (the
 *  owner's alternative is worse), a firming one shrinks them. */
export const INDEX_FALLING_DISCOUNT_MULT = 1.25;
export const INDEX_FIRMING_DISCOUNT_MULT = 0.75;
/** τ_ship = τ_market × distress_factor; the factor is the reservation's
 *  relative drop, floored so a bleeding ship still gets a nonzero τ. */
export const DISTRESS_FACTOR_FLOOR = 0.25;

/** X40.6/X40.10 — the money defaults, surfaced with every list. */
export const DESK_COMM_PCT = 0.05; // address commission + brokerage, the voyage-v2 fixture convention (2.5–3.75 + 1.25)
/** relist_cost: one round of re-working the order — small, but nonzero.
 *  miss_cost is DERIVED per order (gross freight × commission — the fixture
 *  we lose), never a constant. */
export const RELIST_COST_USD = 5000;
/** War-risk allowance when the insurance lane has no quote for the zone —
 *  a config line surfaced with the list, never silently embedded. */
export const WAR_RISK_ALLOWANCE_USD = 50_000;
/** Port costs fallback — the cargo-funnel's standing convention (DAs $50k
 *  flat) until port_context.da_estimate_usd covers both ends. */
export const PORT_COSTS_FALLBACK_USD = 50_000;
/** Load/discharge handling default (mt/day, fshex) — the fixture convention. */
export const HANDLING_RATE_MT_D = 10_000;
/** Bunker price fallback — voyage.ts's standing default; the hub feed is a
 *  procurement item (the repo's market-feeds header says so). */
export const BUNKER_PRICE_FALLBACK_USD = 620;

/** X40.6 floor rule 2 — "equal-cost" tolerance for the prompt tiebreak:
 *  within this $/day band of fixability, an OPEN ship outranks a pending-op
 *  one on a prompt cargo (certainty dominates). */
export const EQUAL_COST_BAND_USD_DAY = 500;

/** X40.7 — commodities whose discharge is typically grab-based at ports with
 *  little shore equipment. A HINT for the gear question only: gear is an
 *  explicit unknown to be asked of owners in the first message, never
 *  inferred from size class. */
export const GRAB_HINT_COMMODITIES = ["clinker", "cement", "scrap"] as const;

export interface X40Config {
  constants_regional_mt: number; constants_ocean_mt: number; ocean_voyage_nm: number;
  upper_cap_mult: number; sf_deadweight_max_m3mt: number;
  vendor_page_cap: number; min_dwt_window_mt: number;
  discharge_allowance_d: number; k_slack_per_op_d: number;
  tau_market_d: number; prompt_laycan_d: number; forward_laycan_d: number;
  resweep_offsets_d: readonly number[];
  distress_idle_per_d_usd: number; distress_idle_cap_d: number; for_orders_discount_usd: number;
  index_falling_discount_mult: number; index_firming_discount_mult: number; distress_factor_floor: number;
  desk_comm_pct: number; relist_cost_usd: number; war_risk_allowance_usd: number;
  port_costs_fallback_usd: number; handling_rate_mt_d: number; bunker_price_fallback_usd: number;
  equal_cost_band_usd_day: number;
}

export function x40Config(over: Partial<X40Config> = {}): X40Config {
  return {
    constants_regional_mt: CONSTANTS_REGIONAL_MT,
    constants_ocean_mt: CONSTANTS_OCEAN_MT,
    ocean_voyage_nm: OCEAN_VOYAGE_NM,
    upper_cap_mult: UPPER_CAP_MULT,
    sf_deadweight_max_m3mt: SF_DEADWEIGHT_MAX_M3MT,
    vendor_page_cap: VENDOR_PAGE_CAP,
    min_dwt_window_mt: MIN_DWT_WINDOW_MT,
    discharge_allowance_d: DISCHARGE_ALLOWANCE_D,
    k_slack_per_op_d: K_SLACK_PER_OP_D,
    tau_market_d: TAU_MARKET_D,
    prompt_laycan_d: PROMPT_LAYCAN_D,
    forward_laycan_d: FORWARD_LAYCAN_D,
    resweep_offsets_d: RESWEEP_OFFSETS_D,
    distress_idle_per_d_usd: DISTRESS_IDLE_PER_D_USD,
    distress_idle_cap_d: DISTRESS_IDLE_CAP_D,
    for_orders_discount_usd: FOR_ORDERS_DISCOUNT_USD,
    index_falling_discount_mult: INDEX_FALLING_DISCOUNT_MULT,
    index_firming_discount_mult: INDEX_FIRMING_DISCOUNT_MULT,
    distress_factor_floor: DISTRESS_FACTOR_FLOOR,
    desk_comm_pct: DESK_COMM_PCT,
    relist_cost_usd: RELIST_COST_USD,
    war_risk_allowance_usd: WAR_RISK_ALLOWANCE_USD,
    port_costs_fallback_usd: PORT_COSTS_FALLBACK_USD,
    handling_rate_mt_d: HANDLING_RATE_MT_D,
    bunker_price_fallback_usd: BUNKER_PRICE_FALLBACK_USD,
    equal_cost_band_usd_day: EQUAL_COST_BAND_USD_DAY,
    ...over,
  };
}
