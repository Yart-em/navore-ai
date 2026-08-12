/**
 * X40 — the tonnage lane's pure rules. Every rule here is a lesson from the
 * 3 August orders (Kamsar bauxite, Qasim/Saleef clinker), where a human
 * overrode the pipeline at four separate points; each override is reducible
 * to a rule, and this module is those rules. Deterministic, no LLM, every
 * assumption returned as a note — the desk must be able to re-derive the call
 * from the list alone (X40.6 floor rule 3).
 */
import {
  TRIM_BANDS, x40Config, classStowageRatio, type X40Config,
} from "./x40-config";
import { matchOpenMarker } from "@/lib/discovery/open-markers";

const DAYS = 86_400_000;

/* ───────────────────────── X40.1 — the deadweight band ───────────────────────── */

export type OptionDirection = "owners" | "charterers" | null;

export interface DeadweightBand {
  min_dwt: number;
  max_dwt: number;
  constants_mt: number;
  regime: "deadweight" | "cubic" | "unconfirmed";
  /** X42.33(a): which quantity regime produced the band — provenance on the
   *  payload, never inferred from notes downstream. */
  branch: "fixed_stem" | "tolerance";
  option_direction: OptionDirection;
  widened_down: boolean;
  /** X46.1(c) — the part-loader admission ceiling, set only on a CAPPED stem
   *  (null on an open ceiling, where nothing needs admitting past the cap, and
   *  on the desk's explicit band, which wins verbatim). An over-band hull up to
   *  this dwt can still take the stem as a PART cargo: she is kept and ranks in
   *  the EDGE cohort behind the widen-ask (X44.12a), never dropped by the cap. */
  part_loader_max_dwt: number | null;
  notes: string[];
}

/**
 * The band is derived, never asked for. required = quantity + constants;
 * 10% MOLOO is OWNERS' option (the ship may declare −10%) so the band widens
 * DOWNWARD; MOLCHOPT does not. Reading this backwards discards half the
 * eligible fleet before the search starts — that was the 3 Aug failure.
 */
export function deadweightBand(
  order: {
    qty_mt: number;
    tolerance?: number | null;        // 0.1 = 10% MOLOO/MOLCHOPT
    option_direction?: OptionDirection;
    stowage_factor?: number | null;   // m³/mt
    laden_nm?: number | null;         // load → discharge, when both ports resolve
    /** X40.5b.3: a GEARED stem's floor is stem × 1.015, never the additive
     *  constants (CS FORTUNE — the ~0% deadfreight ship the flat floor excluded) */
    geared?: boolean;
    /** X42.33(m)(ii): the order's target vessel class — picks the class
     *  stowage ratio for the cubic back-calc (default supramax, named). */
    vessel_class?: string | null;
    /** X44.1: "min X upto FCC in OO" — a FLOOR with an OPEN ceiling. No upper
     *  deadweight cap is applied; larger tonnage ranks on economics instead of
     *  being excluded by a band that contradicts the clause. */
    open_ceiling?: boolean;
    /** X44.1: constants that SCALE with the ship. The flat 1,300/1,680 pair
     *  put a supramax's ocean bunkers onto an 8,000 dwt coaster's floor —
     *  21% of her deadweight, and the reason the band excluded her market. */
    constants_mt?: number;
  },
  cfg: X40Config = x40Config(),
): DeadweightBand {
  const notes: string[] = [];
  // constants: regional vs ocean on the LADEN leg; unknown leg → ocean, the
  // conservative side, and said
  let constants: number;
  if (order.constants_mt != null && order.constants_mt >= 0) {
    // X44.1 — the cargo spec resolved the class, so its constants win over the
    // fleet-wide pair. Stated, so the desk can see which figure priced the floor.
    constants = order.constants_mt;
    notes.push(`constants ${constants} mt — from the CARGO SPEC's resolved class (X44.1), not the fleet-wide default`);
  } else if (order.laden_nm != null && Number.isFinite(order.laden_nm)) {
    constants = order.laden_nm > cfg.ocean_voyage_nm ? cfg.constants_ocean_mt : cfg.constants_regional_mt;
    notes.push(`constants ${constants} mt — ${order.laden_nm > cfg.ocean_voyage_nm ? "ocean" : "regional"} voyage (${Math.round(order.laden_nm)} nm laden)`);
  } else {
    constants = cfg.constants_ocean_mt;
    notes.push(`constants ${constants} mt — voyage distance unknown, ocean assumed (conservative; the band widens, it never quietly narrows)`);
  }

  // the stowage regime: normalize the unit FIRST (values > 3 read as cft —
  // ore's 8–20 cft range can never be m³/mt), then classify: SF × qty ≤
  // cubic → volume binds; the heavy cargoes this desk runs never cube out
  // in a bulker, so intake is pure deadweight
  const sfM3mt = order.stowage_factor == null ? null
    : order.stowage_factor <= 3 ? order.stowage_factor
    : order.stowage_factor / 35.3147;
  let regime: DeadweightBand["regime"];
  if (sfM3mt == null) {
    regime = "unconfirmed";
    notes.push("no stowage factor on the order — regime UNCONFIRMED, deadweight band applied with the caveat stated");
  } else if (sfM3mt <= cfg.sf_deadweight_max_m3mt) {
    regime = "deadweight";
    notes.push(`SF ${order.stowage_factor}${order.stowage_factor != null && order.stowage_factor > 3 ? " cft" : " m³/mt"} (≈${sfM3mt.toFixed(2)} m³/mt) ≤ ${cfg.sf_deadweight_max_m3mt} — the cargo never cubes out in a bulker: intake is pure deadweight, hold volume irrelevant`);
  } else {
    regime = "cubic";
    notes.push(`SF ${order.stowage_factor}${order.stowage_factor != null && order.stowage_factor > 3 ? " cft" : " m³/mt"} (≈${sfM3mt.toFixed(2)} m³/mt) > ${cfg.sf_deadweight_max_m3mt} — VOLUME binds: hold cubic is an explicit unknown the lane cannot see (ask, never assume)`);
  }

  const tol = order.tolerance ?? 0;
  // X42.33(a): tolerance absence is a NAMED assumption, never a silent ?? 0
  // coercing "never populated" into "fixed stem" (the tolerance branch never
  // fired in production because no writer populated the column)
  if (order.tolerance == null) {
    notes.push("no tolerance on the order — FIXED-STEM branch by stated assumption (X42.33a; a range order registers as stem ± tolerance, this order carried none)");
  }
  // the option direction decides WHO picks within the range (the note must
  // match the arithmetic — the desk re-derives calls from these lines)
  let widened = false;
  if (tol > 0) {
    widened = order.option_direction === "owners";
    if (order.option_direction === "owners") {
      notes.push(`${Math.round(tol * 100)}% MOLOO is OWNERS' option — the ship declares within the range; the band spans the full declarable window (floor min-declarable, cap max-declarable-anchored)`);
    } else if (order.option_direction === "charterers") {
      notes.push(`${Math.round(tol * 100)}% MOLCHOPT is charterers' option — same declarable window; the direction changes who picks, never the band's arithmetic`);
    } else {
      notes.push(`${Math.round(tol * 100)}% tolerance with the OPTION DIRECTION UNCONFIRMED — the band spans the full declarable window either way; confirm MOLOO vs MOLCHOPT for who picks`);
    }
  }
  let min: number;
  let max: number;
  // X44.1 — THE OPEN CEILING. "Min 6300 upto FCC in OO" buys at least the
  // minimum and takes whatever more the ship lifts, at owners' option. The
  // band capped at stem × 1.10 and threw away every larger hull the clause
  // invites: on the live Orlivka order that cut 146 in-circle coasters to 11.
  // An open ceiling is expressed as a very high cap rather than Infinity so
  // every downstream comparison, log line and serializer keeps working.
  const OPEN_CEILING_DWT = 400_000;
  // X42.33(a2) — THE UNIFIED FLOOR: min-declarable + REGIONAL constants
  // (1,300) in BOTH branches, on every leg. Additive because non-cargo weight
  // is absolute tonnes, never a percentage of stem; regional even on ocean
  // legs because a floor asks "can she lift the minimum AT ALL" — tank light,
  // top up en route (the Kamsar lesson). Ocean constants (1,680) remain for
  // the laden-leg INTAKE arithmetic below, where the real voyage's bunkers
  // must actually be aboard. The geared stem keeps its own lower edge
  // (X40.5b.3's ×1.015 — the two rules take the MIN, the CS FORTUNE door
  // stays open).
  const minDecl = tol > 0 ? order.qty_mt * (1 - tol) : order.qty_mt;
  const floorConstants = order.constants_mt ?? cfg.constants_regional_mt;
  // Name the SOURCE, not just the figure. X44.1 lets the cargo spec's resolved
  // class supply constants, and a note that says "regional constants 1300"
  // beside a floor built from 200 is worse than no note — the desk audits the
  // sentence, not the arithmetic behind it.
  const floorConstantsLabel = order.constants_mt != null
    ? `class constants ${floorConstants} (X44.1 — from the cargo spec's resolved class, not the fleet-wide default)`
    : `regional constants ${floorConstants}`;
  const a2Floor = minDecl + floorConstants;
  const gearedFloor = order.geared === true ? minDecl * cfg.geared_floor_mult : Infinity;
  const floorEdge = Math.min(a2Floor, gearedFloor);
  if (tol > 0) {
    // tolerance regime (X40.1 rev. 2026-08-04): the tolerance sizes the ship
    // WITHIN the range — the cap anchors to the TOP of the tolerance
    // (~111% of max-declarable). Anchoring the cap to the base quantity
    // discards the mid-fleet.
    const maxDecl = order.qty_mt * (1 + tol);
    min = floorEdge;
    max = order.open_ceiling === true ? OPEN_CEILING_DWT : Math.round(maxDecl * cfg.moloo_cap_mult);
    if (order.open_ceiling === true) {
      notes.push(`OPEN CEILING (X44.1): "up to full cargo capacity" — no upper deadweight cap; a larger ship simply lifts more at owners' option and ranks on economics, never excluded by band`);
    }
    notes.push(`tolerance regime: floor ${Math.round(min)} = min-declarable ${Math.round(minDecl)} + ${floorConstantsLabel}${order.geared === true && gearedFloor < a2Floor ? ` (geared edge ${Math.round(gearedFloor)} = min-declarable × ${cfg.geared_floor_mult} won the MIN — X40.5b.3)` : ""} (X42.33-a2: both branches, every leg); cap ${max} = max-declarable × ${cfg.moloo_cap_mult} — deadfreight is measured against the most cargo the order can legally put on board`);
  } else {
    min = floorEdge;
    if (order.geared === true && gearedFloor < a2Floor) {
      notes.push(`geared stem — the floor is quantity × ${cfg.geared_floor_mult} (X40.5b.3 wins the MIN over the X42.33-a2 additive floor): the ~0%-deadfreight ship is IN, not excluded by a flat floor`);
    } else {
      notes.push(`floor ${Math.round(min)} = stem ${order.qty_mt.toLocaleString()} + ${floorConstantsLabel} (X42.33-a2: the floor asks "can she lift the minimum AT ALL" — regional on every leg; ocean constants ride the intake math, never the floor)`);
    }
    // min/max regime: the ship is paid for exactly the stem — every tonne of
    // spare deadweight is hauled unpaid. Hard cap ~110% of the stem (the
    // desk's 10% deadfreight rule).
    if (order.open_ceiling === true) {
      max = OPEN_CEILING_DWT;
      notes.push(`OPEN CEILING (X44.1): "up to full cargo capacity" — no upper deadweight cap. The deadfreight rule does NOT apply: the charterer is buying the minimum and taking the rest, so a bigger ship is more cargo, not more deadfreight`);
    } else {
      max = Math.round(order.qty_mt * cfg.fixed_cap_mult);
      notes.push(`upper bound ${max} dwt = stem × ${cfg.fixed_cap_mult} — the desk's 10% deadfreight rule: a 43k ship on a 33k min/max dies on the owner's maths`);
    }
  }

  // the effective-intake edge (X40.1 rev. 2026-08-04, Novo wheat; X42.33-m
  // class ratios): both band edges bind on EFFECTIVE intake, not deadweight —
  // effective = min(dwt − constants, grain_cubic/SF). The floor is the MAX of
  // the two edges' dwt requirements (constants ride in tanks, never in the
  // hold's cubic), and the CAP lifts by the same ratio — a big ship's spare
  // deadweight is not deadfreight when cubic binds first. The class stowage
  // ratio (supramax 1.24 m³/dwt default, named) replaces the old single
  // 44.5 cft/dwt constant.
  if (regime === "cubic" && sfM3mt != null) {
    const { ratio: classRatio, named: classNamed } = classStowageRatio(order.vessel_class);
    const cubicRatio = classRatio / sfM3mt; // class m³/dwt ÷ SF m³/mt
    if (cubicRatio < 1) {
      // the quantity the ship must legally take (min-declarable on tolerance,
      // the stem on min/max), and the dwt each edge demands. The intake side
      // keeps the LEG-SCALED constants (the real voyage's bunkers must be
      // aboard — X42.33-a2 confines the regional floor to the "at all" test).
      const qtyNeed = minDecl;
      const dwtEdge = Math.max(qtyNeed + constants, qtyNeed / cubicRatio);
      const capQty = tol > 0 ? order.qty_mt * (1 + tol) * cfg.moloo_cap_mult : order.qty_mt * cfg.fixed_cap_mult;
      const capEdge = Math.max(capQty + constants, capQty / cubicRatio);
      if (dwtEdge > min) {
        notes.push(`floor ${Math.ceil(dwtEdge)} set by volume: SF ${(sfM3mt * 35.3147).toFixed(0)} cft over class ratio ${classRatio} m³/dwt (${classNamed}) — required_dwt = min-declarable ${Math.round(qtyNeed)} × SF ÷ ratio (X42.33-m); per-hull grain cubic refines her own row when known, marginal hulls get cubic_risk and the ASK confirms it`);
        min = Math.ceil(dwtEdge);
      }
      if (capEdge > max) {
        notes.push(`the cap lifts with the same cubic ratio → ${Math.ceil(capEdge)} dwt — spare deadweight is not deadfreight when cubic binds first`);
        max = Math.ceil(capEdge);
      }
      // the inverted-band guard: a stem no handy can cube must SAY so
      if (min > max) {
        notes.push(`BAND INVERTED (${Math.round(min)} > ${max}): no hull in the class cubes this stem at this SF — the band is empty by physics, stated loudly, never silently`);
        max = Math.round(min); // never emit min > max downstream
      }
    }
  }

  // X46.1(c) — the cohort doctrine on CAPPED stems. The cap (max-declarable ×
  // 1.11, or stem × 1.10) is the NORMAL cohort's boundary, not the fleet's:
  // an over-band hull up to max-declarable × 1.6 can still take the stem as a
  // PART cargo (the live Novo run dropped 10,852 hulls on the 26,833–29,516
  // band, the 32–40k part-loaders among them). They are admitted as the EDGE
  // cohort behind the widen-ask (X44.12a) — ranked, priced, never fronting the
  // board — and only a hull beyond the part-loader ceiling is dropped by size.
  let partLoaderMax: number | null = null;
  if (order.open_ceiling !== true) {
    const capQtyBase = tol > 0 ? order.qty_mt * (1 + tol) : order.qty_mt;
    partLoaderMax = Math.max(max, Math.round(capQtyBase * cfg.part_loader_cap_mult));
    notes.push(
      `part-loader ceiling ${partLoaderMax.toLocaleString()} dwt = ${tol > 0 ? "max-declarable" : "stem"} ${Math.round(capQtyBase).toLocaleString()} × ${cfg.part_loader_cap_mult} (X46.1c): ` +
      `an over-band hull up to this can still take the stem as a PART cargo — she ranks in the EDGE cohort behind the widen-ask, never dropped by the cap; ` +
      `beyond the ceiling she cannot plausibly part-load the stem and the size drop stands`,
    );
  }

  return {
    min_dwt: Math.round(min),
    max_dwt: max,
    constants_mt: constants,
    regime,
    branch: tol > 0 ? "tolerance" : "fixed_stem",
    option_direction: order.option_direction ?? null,
    widened_down: widened,
    part_loader_max_dwt: partLoaderMax,
    notes,
  };
}

/* ───────────────────────── X40.2 — the vendor page cap ───────────────────────── */

/**
 * Every capped or fanned-out vendor call compares returned-count against the
 * page cap. A slice at the cap is TRUNCATED, not complete — and biased
 * (fastest queries return first, skews small). Re-slice finer and recurse;
 * the reslices are logged; a window still at cap at the finest slice is a
 * loud residual, never a silent one. (3 Aug: one 500-dwt slice hid five
 * ships; X38: 600 of 1,726 returned with no error.)
 */
export async function fetchDwtWindowReconciled<T>(
  minDwt: number,
  maxDwt: number,
  fetchWindow: (lo: number, hi: number) => Promise<T[]>,
  opts: {
    pageCap: number;
    minWindowMt: number;
    onReslice?: (note: string) => void;
  },
): Promise<{ rows: T[]; reslices: string[] }> {
  const reslices: string[] = [];
  const go = async (lo: number, hi: number): Promise<T[]> => {
    const rows = await fetchWindow(lo, hi);
    if (rows.length < opts.pageCap) return rows;
    if (hi - lo <= opts.minWindowMt) {
      const note = `dwt window ${lo}–${hi} STILL at the ${opts.pageCap}-row page cap at the finest slice — RESIDUAL TRUNCATION, loud`;
      reslices.push(note);
      opts.onReslice?.(note);
      return rows;
    }
    const mid = Math.floor((lo + hi) / 2);
    const note = `dwt window ${lo}–${hi} returned the ${opts.pageCap}-row page cap — truncated, re-slicing ${lo}–${mid} + ${mid}–${hi}`;
    reslices.push(note);
    opts.onReslice?.(note);
    const [a, b] = await Promise.all([go(lo, mid), go(mid, hi)]);
    return [...a, ...b];
  };
  return { rows: await go(minDwt, maxDwt), reslices };
}

/* ───────────────────────── X40.3 — trim, absolutely ───────────────────────── */

export type TrimClass = "laden" | "ballast" | "unknown";

/**
 * draught_max from the vendor is NOT the summer draft — 103 of 213 ships
 * reported current above "maximum" on 3 Aug (MAESTRO 13.4 vs 7.2, DIXON 13.0
 * vs 6.7). Ratios above 1.0 are physically impossible, so the field is some
 * other measure and is unusable as a denominator. Trim reads from ABSOLUTE
 * draught, banded by size class; between the bands the lane claims NOTHING.
 */
export function trimClass(draught_m: number | null | undefined, dwt: number | null | undefined): TrimClass {
  if (draught_m == null || dwt == null) return "unknown";
  const band = TRIM_BANDS.find((b) => dwt >= b.min_dwt && dwt < b.max_dwt);
  if (!band) return "unknown"; // outside the banded classes: claim nothing
  if (draught_m >= band.laden_ge_m) return "laden";
  if (draught_m <= band.ballast_le_m) return "ballast";
  return "unknown"; // between the bands: claim nothing — the coaster doctrine
}

/** The guard: current draught above the "maximum" marks the field unusable —
 *  no ratio may ever be computed against it. */
export function draughtMaxUsable(current_draught_m: number | null | undefined, draught_max_m: number | null | undefined): boolean {
  if (current_draught_m == null || draught_max_m == null) return false;
  return current_draught_m <= draught_max_m;
}

export interface TrimContext {
  /** "anchored" | "moored" | "underway" — the speed-derived status */
  status?: string | null;
  destination_text?: string | null;
  dest_port_code?: string | null;
  days_stationary?: number | null;
  /** her DESIGN (summer) draft — the registry's draft_m, the only denominator
   *  the ratio rule may use (the vendor's draught_max is proven unusable) */
  design_draft_m?: number | null;
}

export interface TrimVerdict {
  trim: TrimClass;
  /** which rule decided — rides the candidate row, re-derivable by the desk */
  basis: string;
  band: string | null;
}

/**
 * X42.23(b) — the dead zone resolves from CONTEXT before it quarantines
 * (X40.6b.1's first half, which never existed: a 3.5 m gap made quarantine
 * the DEFAULT outcome — 20 of 20 swept hulls on 2026-08-06). The ladder,
 * each step named on the row:
 *
 *   1. design-draft ratio (secondary): ≥0.90 of summer marks laden, ≤0.72
 *      ballast — only when the current draught does not EXCEED the design
 *      mark (a field that contradicts itself judges nothing);
 *   2. moored ≥1 d in the dead zone: she is working cargo, so she arrived
 *      laden — trim now is laden/discharging;
 *   3. underway: a destination (a real one, not an open marker) means an
 *      employed passage → laden; no destination → an open ship → ballast;
 *   4. anchored with NO destination → an open ship waiting → ballast;
 *   5. still unresolved → unknown, with the zone named — the quarantine
 *      half survives intact.
 */
export function trimClassWithContext(
  draught_m: number | null | undefined,
  dwt: number | null | undefined,
  ctx: TrimContext = {},
): TrimVerdict {
  const band = dwt != null ? TRIM_BANDS.find((b) => dwt >= b.min_dwt && dwt < b.max_dwt) : undefined;
  const direct = trimClass(draught_m, dwt);
  if (direct !== "unknown") {
    return {
      trim: direct,
      basis: `draught ${draught_m} m vs ${band!.cls} bands (≤${band!.ballast_le_m} ballast / ≥${band!.laden_ge_m} laden)`,
      band: band!.cls,
    };
  }
  if (draught_m == null || dwt == null) {
    return { trim: "unknown", basis: `no ${draught_m == null ? "draught" : "dwt"} — trim unresolvable`, band: null };
  }
  if (!band) {
    return { trim: "unknown", basis: `dwt ${dwt.toLocaleString()} outside every trim band — claim nothing`, band: null };
  }

  // 1. the design-draft ratio — the SECONDARY rule
  if (draughtMaxUsable(draught_m, ctx.design_draft_m)) {
    const ratio = draught_m / ctx.design_draft_m!;
    if (ratio >= 0.9) return { trim: "laden", basis: `dead-zone draught ${draught_m} m resolved LADEN — ${ratio.toFixed(2)} of her ${ctx.design_draft_m} m summer marks`, band: band.cls };
    if (ratio <= 0.72) return { trim: "ballast", basis: `dead-zone draught ${draught_m} m resolved BALLAST — ${ratio.toFixed(2)} of her ${ctx.design_draft_m} m summer marks`, band: band.cls };
  }

  // 2. moored and stationary — working cargo, so she arrived laden
  if (ctx.status === "moored" && (ctx.days_stationary ?? 0) >= 1) {
    return { trim: "laden", basis: `dead-zone draught ${draught_m} m, moored ${ctx.days_stationary} d — working cargo; arrived laden (discharging)`, band: band.cls };
  }

  // 3/4. movement + destination
  const hasDest = !!ctx.dest_port_code || (!!ctx.destination_text && !matchOpenMarker(ctx.destination_text));
  if (ctx.status === "underway") {
    return hasDest
      ? { trim: "laden", basis: `dead-zone draught ${draught_m} m, underway to ${ctx.dest_port_code ?? ctx.destination_text} — an employed passage`, band: band.cls }
      : { trim: "ballast", basis: `dead-zone draught ${draught_m} m, underway with NO destination — an open ship looking`, band: band.cls };
  }
  if (ctx.status === "anchored" && !hasDest) {
    return { trim: "ballast", basis: `dead-zone draught ${draught_m} m, anchored destinationless — an open ship waiting`, band: band.cls };
  }

  // 5. the quarantine half, intact
  return { trim: "unknown", basis: `dead-zone draught ${draught_m} m (${band.cls} ${band.ballast_le_m}–${band.laden_ge_m} m) — context cannot resolve her`, band: band.cls };
}

/* ───────────────────────── X40.5 — money weights, computed ───────────────────────── */

export interface DayRates {
  ballast_day_usd: number;
  idle_day_usd: number;
  /** ballast ÷ idle — the ratio emerges; it was 1.9:1 on both 3 Aug orders
   *  against a desk intuition of 3:1 that over-penalised ballast by ~70%. */
  ratio: number;
  basis: string;
}

/**
 * Never a hand-set weighting: ballast_day = hire + sea consumption × bunker;
 * idle_day = hire + aux consumption × bunker. The ratio EMERGES per run from
 * the class hire and the bunker hub, it is never constant in code.
 */
export function dayRates(input: {
  hire_usd_day: number;
  consumption_ballast_mt_d: number; // sea-going, ballast passage
  consumption_idle_mt_d: number;    // aux at anchor/idle
  bunker_price_usd: number;
  basis: string;                    // where hire/bunker came from — quotable
}): DayRates {
  const ballast = input.hire_usd_day + input.consumption_ballast_mt_d * input.bunker_price_usd;
  const idle = input.hire_usd_day + input.consumption_idle_mt_d * input.bunker_price_usd;
  return {
    ballast_day_usd: Math.round(ballast),
    idle_day_usd: Math.round(idle),
    ratio: Math.round((ballast / idle) * 100) / 100,
    basis: input.basis,
  };
}

/* ───────────────────────── X40.6 — the laycan well ───────────────────────── */

export type Readiness =
  | "open"
  | "discharging_at_load_port"
  | "inbound_laden"
  | "discharge_elsewhere_then_ballast"
  | "unknown";

/** Pending operations per readiness class, as defined in X40.6. An UNKNOWN
 *  readiness carries the maximum — never the benefit of the doubt. */
export const PENDING_OPS: Record<Readiness, number> = {
  open: 0,
  discharging_at_load_port: 1,
  inbound_laden: 2,
  discharge_elsewhere_then_ballast: 3,
  unknown: 3,
};

export interface WellVerdict {
  slack_d: number;
  idle_d: number;
  pending_ops: number;
  /** slack < k × pending_ops — flagged, never silently dropped, never a sole candidate */
  laycan_risk: boolean;
  /** forward laycan + open now — she fixes an intermediate and is gone */
  bridge_or_gone: boolean;
  /** idle_d > 2τ — ranks below ships whose free_at lands inside [open−2d, cut] */
  will_not_wait: boolean;
  /** prompt laycan + OPEN — certainty dominates: outranks equal-cost pending-op ships */
  prompt_open_advantage: boolean;
  tau_d: number;
  regime: "prompt" | "forward" | "shoulder";
  notes: string[];
}

/**
 * The well, floor-rule form (the probabilistic terms land with the desk's
 * quantified miss/relist costs — until then these rules are the ranking, and
 * every candidate shows readiness, slack and idle_d so the human can always
 * re-derive the call).
 */
export function laycanWell(input: {
  readiness: Readiness;
  free_at_ms: number;       // ready to load at the load port (after discharge + ballast for laden ships)
  laycan_from_ms: number;
  laycan_to_ms: number;     // cancelling
  now_ms: number;
  tau_d?: number;           // ship-specific τ (τ_market × distress factor); default τ_market
}, cfg: X40Config = x40Config()): WellVerdict {
  const tau = input.tau_d ?? cfg.tau_market_d;
  const pending = PENDING_OPS[input.readiness];
  const slack = (input.laycan_to_ms - input.free_at_ms) / DAYS;
  const idle = Math.max(0, (input.laycan_from_ms - input.free_at_ms) / DAYS);
  const daysOut = (input.laycan_from_ms - input.now_ms) / DAYS;
  const prompt = daysOut <= cfg.prompt_laycan_d;
  const forward = daysOut > cfg.forward_laycan_d;
  const laycanRisk = slack < cfg.k_slack_per_op_d * pending;
  // "idle-now" tolerates the funnel's ETA buffer: free within ~2 days is
  // effectively open now, and against a forward laycan her realistic path
  // back is an intermediate fixture that re-times her into the well
  const openNow = input.free_at_ms - input.now_ms <= 2 * DAYS;
  const bridgeOrGone = forward && openNow && idle > 0;
  const willNotWait = idle > 2 * tau;
  const notes: string[] = [];
  if (laycanRisk) notes.push(`slack ${slack.toFixed(1)} d < ${cfg.k_slack_per_op_d} × ${pending} pending ops — laycan_risk: flagged, never silently dropped, never offered alone`);
  if (bridgeOrGone) notes.push(`open now against a laycan ${daysOut.toFixed(0)} d out — bridge_or_gone: her realistic path back is an intermediate fixture; the list re-sweeps rather than trusting this snapshot`);
  if (willNotWait) notes.push(`idle ${idle.toFixed(1)} d > 2τ (${(2 * tau).toFixed(1)} d, τ ${tau.toFixed(1)}) — will_not_wait: ranks below ships whose free_at lands inside the window`);
  return {
    slack_d: Math.round(slack * 10) / 10,
    idle_d: Math.round(idle * 10) / 10,
    pending_ops: pending,
    laycan_risk: laycanRisk,
    bridge_or_gone: bridgeOrGone,
    will_not_wait: willNotWait,
    // a ship that will not wait has NO certainty advantage — the two claims
    // can never ride the same candidate (bounty: the desk re-derives the call
    // from these flags, and both firing is a contradiction)
    prompt_open_advantage: prompt && input.readiness === "open" && !willNotWait,
    tau_d: Math.round(tau * 100) / 100,
    // three regimes, one definition everywhere: prompt ≤ prompt_laycan_d,
    // forward > forward_laycan_d, and the shoulder between them is neither
    // (no bridge_or_gone, no re-sweep — the well says so rather than
    // pretending a 6-day laycan is either)
    regime: prompt ? "prompt" : forward ? "forward" : "shoulder",
    notes,
  };
}

/* ───────────────────────── X40.10 — fixability ───────────────────────── */

export interface MotivationDiscount {
  signal: string;
  amount_usd_day: number;
  source: string;
  as_of: string;
}

export interface Motivation {
  discounts: MotivationDiscount[];
  total_usd_day: number;
  /** τ multiplier: the reservation's relative drop, floored. Distress is
   *  urgency, not loyalty — it lowers the reservation AND shortens τ. */
  distress_factor: number;
}

/**
 * The motivation signals, each a dated claim: stopped + ballast trim near a
 * load area (−$400/day per observed day, cap 7), destination FOR ORDERS /
 * blank (−$1,000), scaled by index direction (falling widens, firming
 * shrinks). Returns the sum and the distress factor for τ_ship.
 */
export function motivationDiscounts(input: {
  days_stopped_ballast?: number | null;
  destination_text?: string | null;
  index_direction?: "falling" | "firming" | "flat" | null;
  index_tce_usd_day: number;   // for the distress factor's relative drop
  age_factor: number;
  now: Date;
}, cfg: X40Config = x40Config()): Motivation {
  const mult = input.index_direction === "falling" ? cfg.index_falling_discount_mult
    : input.index_direction === "firming" ? cfg.index_firming_discount_mult
    : 1;
  const discounts: MotivationDiscount[] = [];
  const stoppedDays = input.days_stopped_ballast != null
    ? Math.min(input.days_stopped_ballast, cfg.distress_idle_cap_d)
    : 0;
  if (stoppedDays > 0) {
    discounts.push({
      signal: `stopped + ballast trim at/near a load area, ${stoppedDays} observed day(s)`,
      amount_usd_day: Math.round(cfg.distress_idle_per_d_usd * stoppedDays * mult),
      source: "ais trim + nav status (X40.3)",
      as_of: input.now.toISOString().slice(0, 10),
    });
  }
  const dest = (input.destination_text ?? "").trim();
  // X46.3: the X14.2b DICTIONARY decides the open advertisement — was a lone
  // /^for orders/ regex; "TO ORDER"/"ORDER"/"AWAITING ORDERS" are the same
  // self-declared open signal
  if (dest === "" || matchOpenMarker(dest) != null) {
    discounts.push({
      signal: dest === "" ? "destination blank — an advertisement of openness" : `destination "${dest}" — an advertisement of openness`,
      amount_usd_day: Math.round(cfg.for_orders_discount_usd * mult),
      source: "ais destination field",
      as_of: input.now.toISOString().slice(0, 10),
    });
  }
  const total = discounts.reduce((s, d) => s + d.amount_usd_day, 0);
  const reservationBefore = input.index_tce_usd_day * input.age_factor;
  const factor = reservationBefore > 0
    ? Math.max(cfg.distress_factor_floor, (reservationBefore - total) / reservationBefore)
    : 1;
  return { discounts, total_usd_day: total, distress_factor: Math.round(factor * 1000) / 1000 };
}

export function ageFactor(built_year: number | null | undefined): number {
  if (built_year == null) return 1.0; // an unverified age claims no discount
  if (built_year >= 2015) return 1.0;
  if (built_year >= 2005) return 0.9;
  return 0.78;
}

/** The single intake computation — min(stem after the option direction, dwt
 *  − constants). Charterers' option can raise the ask; OWNERS' (MOLOO) never
 *  raises what she'll load. Shared by the lane's bunker math and the
 *  fixability score so the two can never drift. */
export function intakeFor(
  dwt: number,
  order: { qty_mt: number; tolerance?: number | null; option_direction?: OptionDirection },
  constants_mt: number,
): number {
  const qtyAdj = order.qty_mt * (1 + (order.option_direction === "charterers" ? (order.tolerance ?? 0) : 0));
  return Math.max(0, Math.min(qtyAdj, dwt - constants_mt));
}

export interface FixabilityScore {
  intake_mt: number;
  voyage_days: number;
  implied_tce_usd_day: number;
  reservation_tce_usd_day: number;
  /** implied − reservation: the rank. Positive = she should take it. */
  fixability_usd_day: number;
  clears: boolean;
  /** the freight idea at which implied = reservation — the desk's counter-number */
  clearing_freight_usd_mt: number;
  motivation: Motivation;
  basis: string[];
}

/**
 * Rank by P(fix), not by the owner's cost. implied_TCE at the charterer's
 * idea F against the owner's reservation (index × age − motivation). Idle
 * enters BOTH sides with the correct sign — it lengthens voyage_days (why
 * open-now ships sink on forward laycans) and lowers reservation (why they
 * rise on prompt ones). The X40.6 tension resolves without a regime switch.
 */
export function fixabilityScore(input: {
  dwt: number;
  built_year?: number | null;
  order: { qty_mt: number; tolerance?: number | null; option_direction?: OptionDirection; freight_idea_usd_mt: number };
  constants_mt: number;
  voyage: {
    idle_d: number; ballast_d: number; laden_d: number;
    bunkers_usd: number; port_costs_usd: number; war_risk_usd: number;
    basis: string[];
  };
  index_tce_usd_day: number;
  motivation: Motivation;
  /** X40.6b.3: pre-laycan idle is NEVER a charterer cost on a voyage
   *  candidacy — it feeds P(gone) only. idle_cost belongs to TCT-delivered-
   *  early math, which is not this lane. Default false (voyage cargoes). */
  charge_idle?: boolean;
}, cfg: X40Config = x40Config()): FixabilityScore {
  const intake = intakeFor(input.dwt, input.order, input.constants_mt);
  const v = input.voyage;
  const portDays = (intake / cfg.handling_rate_mt_d) * 2; // load + discharge, fshex
  const voyageDays = (input.charge_idle === true ? v.idle_d : 0) + v.ballast_d + v.laden_d + portDays;
  const comm = cfg.desk_comm_pct;
  const F = input.order.freight_idea_usd_mt;
  const implied = voyageDays > 0
    ? (F * intake * (1 - comm) - v.bunkers_usd - v.port_costs_usd - v.war_risk_usd) / voyageDays
    : 0;
  const reservation = input.index_tce_usd_day * ageFactor(input.built_year) - input.motivation.total_usd_day;
  const clearing = intake > 0
    ? (reservation * voyageDays + v.bunkers_usd + v.port_costs_usd + v.war_risk_usd) / (intake * (1 - comm))
    : Infinity;
  return {
    intake_mt: Math.round(intake),
    voyage_days: Math.round(voyageDays * 10) / 10,
    implied_tce_usd_day: Math.round(implied),
    reservation_tce_usd_day: Math.round(reservation),
    fixability_usd_day: Math.round(implied - reservation),
    clears: implied >= reservation,
    clearing_freight_usd_mt: Math.round(clearing * 100) / 100,
    motivation: input.motivation,
    basis: v.basis,
  };
}
