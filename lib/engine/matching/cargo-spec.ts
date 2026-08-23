/**
 * X44.1–X44.3 — THE CARGO SPEC: what the cargo actually needs, before any
 * filter touches a vessel.
 *
 * The defects this replaces, all measured on the live 6,300 mt Orlivka order
 * (2026-08-09):
 *
 *  - the band added the SUPRAMAX preset's 1,680 t constants to a 6,300 mt
 *    coaster stem because `vessel_class` was unset and supramax is the
 *    default. A coaster's real constants are ~200 t. 146 in-circle coasters
 *    became 11.
 *  - "Min 6300 upto FCC in OO" is a FLOOR WITH AN OPEN CEILING, and the band
 *    capped at stem × 1.10. Every larger hull that could lift the minimum —
 *    which is exactly what "up to full cargo capacity in owners' option"
 *    invites — was thrown away.
 *  - the draft gate compared SUMMER MARKS to the port maximum ("summer draft
 *    8.1 m > UAORL max 7 m — she cannot load here"). Ships load BELOW their
 *    marks. The real question is her INTAKE at the allowed draft, which is
 *    also the answer the charterer asked for in the order itself: "Please
 *    advise her intake bss 6.5 mW and 7m FW".
 *  - "Laycan Sulina 16-18" parsed as dates only. A basis point is the
 *    presenting obligation for vessels approaching from OUTSIDE; a ship
 *    already up the river has passed it and must never be routed back.
 *
 * Everything here is arithmetic with its assumption named. The reasoning seat
 * reads these and judges; it never recomputes them (X43.6). No model call
 * lives in this file — it is lib/engine and the tripwire enforces it.
 */

/* ────────────────────── X44.1 per-class constants ────────────────────── */

export interface ClassConstants {
  cls: string;
  /** bunkers + fresh water + stores + crew effects, in tonnes */
  constants_mt: number;
  /** the service speed the reachability cone should actually use */
  service_speed_kn: number;
  basis: string;
}

/**
 * Constants scale with the ship. One flat pair for the whole fleet is what
 * put 1,680 t (a supramax's ocean bunkers) onto an 8,000 dwt coaster's floor
 * — 21% of her deadweight, and the reason the band excluded her own market.
 *
 * Desk-tunable in the same spirit as commodity_sf: these are the working
 * numbers, stated, not laws of nature.
 */
export const CLASS_CONSTANTS: ClassConstants[] = [
  { cls: "coaster", constants_mt: 200, service_speed_kn: 10.0, basis: "coaster/sea-river: small tanks, short legs, minimal stores" },
  { cls: "handysize", constants_mt: 700, service_speed_kn: 12.0, basis: "handysize: regional bunkers, moderate stores" },
  { cls: "handymax_supramax", constants_mt: 1_300, service_speed_kn: 13.0, basis: "handymax/supramax: the desk's regional constants figure" },
  { cls: "panamax_kamsarmax", constants_mt: 1_800, service_speed_kn: 13.5, basis: "panamax/kamsarmax: ocean legs, full bunkers aboard" },
  { cls: "capesize", constants_mt: 2_800, service_speed_kn: 13.0, basis: "capesize: long-haul ocean bunkers" },
];

/** dwt → the class whose constants and speed apply. */
export function classFor(dwt: number): ClassConstants {
  if (dwt < 10_000) return CLASS_CONSTANTS[0];
  if (dwt < 27_000) return CLASS_CONSTANTS[1];
  if (dwt < 65_000) return CLASS_CONSTANTS[2];
  if (dwt < 100_000) return CLASS_CONSTANTS[3];
  return CLASS_CONSTANTS[4];
}

/** The dwt window a class NAME denotes — the inverse of classFor's
 *  boundaries, so the two can never drift apart. "Panamax from Argentina"
 *  IS a deadweight requirement: an order with a class and no stem was being
 *  refused ("no stem quantity and no dwt_min") when the class had answered
 *  the question the refusal asked. Broker orders name classes far more often
 *  than they name numbers. */
export function classDwtWindow(name: string | null | undefined): { min_dwt: number; max_dwt: number; cls: string } | null {
  const c = classByName(name);
  if (!c) return null;
  const BOUNDS: Record<string, [number, number]> = {
    coaster: [1_000, 10_000],
    handysize: [10_000, 27_000],
    handymax_supramax: [27_000, 65_000],
    panamax_kamsarmax: [65_000, 100_000],
    capesize: [100_000, 400_000],
  };
  const [min, max] = BOUNDS[c.cls];
  return { min_dwt: min, max_dwt: max, cls: c.cls };
}

/** Named class → its constants; unknown name returns null rather than a guess. */
export function classByName(name: string | null | undefined): ClassConstants | null {
  const n = (name ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!n) return null;
  const direct = CLASS_CONSTANTS.find((c) => c.cls === n);
  if (direct) return direct;
  if (/coaster|sea_river|river/.test(n)) return CLASS_CONSTANTS[0];
  if (/handysize|handy$/.test(n)) return CLASS_CONSTANTS[1];
  if (/handymax|supra|ultra/.test(n)) return CLASS_CONSTANTS[2];
  if (/panamax|kamsar|post_panamax/.test(n)) return CLASS_CONSTANTS[3];
  if (/cape|newcastle|vloc/.test(n)) return CLASS_CONSTANTS[4];
  return null;
}

/* ─────────────────── X44.1 the quantity regime ─────────────────── */

export type QuantityRegime = "fixed_stem" | "tolerance" | "floor_open_ceiling";

export interface QuantityRead {
  regime: QuantityRegime;
  min_mt: number;
  /** null = OPEN — "up to full cargo capacity", owners declare on the day */
  max_mt: number | null;
  basis: string;
}

/**
 * "Min 6300 upto FCC in OO" / "min 25,000 max full cargo" / "part cargo
 * min X" — a FLOOR with an open ceiling. The charterer is buying at least
 * the minimum and will take whatever more the ship can lift, at owners'
 * option. Capping the search at min × 1.10 is the opposite of what the
 * clause says.
 */
export function readQuantity(args: {
  qty_mt: number;
  qty_max_mt?: number | null;
  tolerance?: number | null;
  terms_text?: string | null;
}): QuantityRead {
  const t = (args.terms_text ?? "").toLowerCase();
  // "upto fcc", "up to full cargo", "max fcc", "full cargo capacity"
  const openCeiling = /\b(up\s*to|upto|max)\b[^.]{0,24}\b(fcc|full\s+cargo)\b/.test(t) || /\bfcc\b/.test(t);
  if (openCeiling) {
    return {
      regime: "floor_open_ceiling",
      min_mt: args.qty_mt,
      max_mt: null,
      basis:
        `"up to full cargo capacity" — a FLOOR of ${args.qty_mt.toLocaleString()} mt with an OPEN ceiling at owners' option. ` +
        "No upper deadweight cap: every hull that lifts the minimum qualifies, and a bigger ship simply lifts more " +
        "(X44.1 — capping at stem × 1.1 discarded the market this clause invites)",
    };
  }
  if (args.qty_max_mt != null && args.qty_max_mt > args.qty_mt) {
    return { regime: "tolerance", min_mt: args.qty_mt, max_mt: args.qty_max_mt, basis: `stated range ${args.qty_mt.toLocaleString()}–${args.qty_max_mt.toLocaleString()} mt` };
  }
  const tol = args.tolerance ?? 0;
  if (tol > 0) {
    return {
      regime: "tolerance",
      min_mt: Math.round(args.qty_mt * (1 - tol)),
      max_mt: Math.round(args.qty_mt * (1 + tol)),
      basis: `${Math.round(tol * 100)}% tolerance → declarable ${Math.round(args.qty_mt * (1 - tol)).toLocaleString()}–${Math.round(args.qty_mt * (1 + tol)).toLocaleString()} mt`,
    };
  }
  return { regime: "fixed_stem", min_mt: args.qty_mt, max_mt: args.qty_mt, basis: `fixed stem ${args.qty_mt.toLocaleString()} mt — no tolerance and no FCC clause stated` };
}

/* ─────────────────── X44.2 draft-limited intake ─────────────────── */

export interface IntakeRead {
  /** cargo tonnes she can lift at the allowed draft, after constants */
  intake_mt: number | null;
  /** deadweight available at that draft, before constants */
  dwt_at_draft_mt: number | null;
  constants_mt: number;
  basis: string;
  /** true when the draft/dwt pair is not physically plausible */
  data_suspect: boolean;
}

/** Fresh water costs ~2.5% of draft-limited deadweight vs salt (roughly FWA). */
const FW_PENALTY = 0.975;

/**
 * Intake at a limiting draft.
 *
 * A ship with 8.1 m summer marks is NOT barred from a 7 m river — she loads
 * to 7 m and lifts less. The approximation: deadweight scales with immersion
 * roughly linearly over the working range, so dwt_at_draft ≈ dwt × (allowed /
 * summer). Crude, and NAMED as crude — it is the same shape as the TPC
 * arithmetic a broker does in his head, and it is vastly closer to the truth
 * than excluding her.
 */
export function intakeAtDraft(args: {
  dwt: number | null | undefined;
  summer_draft_m: number | null | undefined;
  allowed_draft_m: number;
  fresh_water?: boolean;
  /** overrides the class default when the caller knows better */
  constants_mt?: number;
  /** X52.9.1 (X47.B.16): what the summer_draft_m value IS. The registry's one
   *  draft column holds the AIS-OBSERVED max draught today (0124's
   *  vessel_draught_observed view says so under the honest name) — pass
   *  "ais_observed" and every priced basis carries the ASSUMED marker until a
   *  registry summer draft lands. Absent keeps the legacy basis verbatim. */
  draft_source?: "registry" | "ais_observed";
}): IntakeRead {
  const { dwt, summer_draft_m, allowed_draft_m } = args;
  const assumedMarks = args.draft_source === "ais_observed"
    ? " (her marks are the AIS-OBSERVED max draught — ASSUMED as the summer marks until a registry summer draft lands, X47.B.16)"
    : "";
  if (dwt == null || !(dwt > 0)) {
    return { intake_mt: null, dwt_at_draft_mt: null, constants_mt: 0, data_suspect: false, basis: "no deadweight on file — intake cannot be computed (unsized, named)" };
  }
  const cls = classFor(dwt);
  const constants = args.constants_mt ?? cls.constants_mt;
  if (summer_draft_m == null || !(summer_draft_m > 0)) {
    return {
      intake_mt: null, dwt_at_draft_mt: null, constants_mt: constants, data_suspect: false,
      basis: `no summer draft on file for a ${dwt.toLocaleString()} dwt hull — intake at ${allowed_draft_m} m UNKNOWN, never assumed (statics gap)`,
    };
  }
  const suspect = !draftPlausible(dwt, summer_draft_m);
  if (allowed_draft_m >= summer_draft_m) {
    const intake = Math.round(dwt - constants);
    return {
      intake_mt: intake, dwt_at_draft_mt: Math.round(dwt), constants_mt: constants, data_suspect: suspect,
      basis: `allowed ${allowed_draft_m} m ≥ her ${summer_draft_m} m marks — she loads full: ${dwt.toLocaleString()} dwt − ${constants} t constants (${cls.cls}) = ${intake.toLocaleString()} mt intake` + assumedMarks,
    };
  }
  const ratio = allowed_draft_m / summer_draft_m;
  const fw = args.fresh_water === true ? FW_PENALTY : 1;
  const dwtAtDraft = dwt * ratio * fw;
  const intake = Math.round(dwtAtDraft - constants);
  return {
    intake_mt: intake, dwt_at_draft_mt: Math.round(dwtAtDraft), constants_mt: constants, data_suspect: suspect,
    basis:
      `${dwt.toLocaleString()} dwt × (${allowed_draft_m} / ${summer_draft_m} m)${args.fresh_water === true ? " × 0.975 FW" : ""} ` +
      `= ${Math.round(dwtAtDraft).toLocaleString()} dwt at draft − ${constants} t constants (${cls.cls}) = ${intake.toLocaleString()} mt intake ` +
      "(linear-immersion approximation, ASSUMED — a trim/stability book would refine it)" + assumedMarks,
  };
}

/**
 * A sanity check on the statics themselves. Live example: ASTROL 2 carries
 * 8,100 dwt on 3.70 m summer marks — no hull of that deadweight floats that
 * shallow. Computing an intake on it produces a confident wrong number, so
 * the pair is flagged and the caller treats her as unsized.
 */
export function draftPlausible(dwt: number, summer_draft_m: number): boolean {
  if (!(dwt > 0) || !(summer_draft_m > 0)) return false;
  // Draft does not scale linearly with deadweight — it scales roughly as the
  // cube-ish root of it, so a flat dwt-per-metre band is useless (it passes a
  // 2,189 t/m hull as happily as a 1,200 t/m one). This power law is fitted
  // to real bulkers: 8k→6.4 m, 30k→10.0, 56k→12.3, 76k→13.7, 180k→18.4.
  // The ±35% window is deliberately generous, because shallow-draft river-sea
  // designs are REAL (VOLGA: 8,010 dwt on 5.5 m marks is a genuine hull) and
  // this check exists to catch corrupt statics, not to second-guess naval
  // architecture.
  const expected = 0.30 * Math.pow(dwt, 0.34);
  const ratio = summer_draft_m / expected;
  return ratio >= 0.65 && ratio <= 1.35;
}

/**
 * X44.6 — the deepest summer draft a hull of `dwt` could plausibly have, from
 * the same power law. Its use is ORDERING, not exclusion: statics are what we
 * are about to buy, so the only size signal available beforehand is the fix's
 * own draught, and a hull already drawing more than the band's ceiling could
 * ever draw is not the coaster we are shopping for. She sorts last, and if the
 * budget never reaches her she is named as unasked — never silently dropped.
 */
export function plausibleDraftCeilingM(dwt: number): number {
  if (!(dwt > 0)) return Infinity;
  return 0.30 * Math.pow(dwt, 0.34) * 1.35;
}

/**
 * The class curve's EXPECTED summer draft for a hull of `dwt` — the fallback
 * mark when statics are missing or implausible. Doctrine (Artem, 2026-08-09):
 * draft is an ECONOMICS input, never a disqualifier — a 20,000 dwt hull
 * part-loading to exactly 7 m is a legitimate candidate who lifts fewer
 * tonnes at a higher $/mt, and the ranking already knows what to do with
 * that. So an absent or corrupt mark is replaced by this estimate, LOUDLY
 * flagged as assumed, and she is priced — never held out for want of a
 * number we can approximate.
 */
export function expectedSummerDraftM(dwt: number): number | null {
  if (!(dwt > 0)) return null;
  return Math.round(0.30 * Math.pow(dwt, 0.34) * 100) / 100;
}

/**
 * Cubic-side intake and the LADEN SAILING DRAFT that goes with a load.
 *
 * The physics Artem asked to encode: a ship stows ≈`ratio` m³ per
 * deadweight-tonne (coaster/handy ≈1.24); a cargo needing MORE cubic per
 * tonne than that (wheat at 47 cft ≈ 1.33 m³/mt) fills the holds before the
 * deadweight — volume-full ≈ dwt × ratio ÷ SF ≈ 93% of dwt for wheat — so a
 * FULL ship sails ABOVE her marks. Denser-than-ratio cargoes reach the marks.
 * Linear immersion approximates the sailing draft at any load; the same
 * approximation intakeAtDraft already leans on, and flagged the same way.
 */
export function cubicFullMt(dwt: number, sf: number | null | undefined, ratio_m3dwt: number): number | null {
  if (!(dwt > 0) || sf == null || !(sf > 0) || !(ratio_m3dwt > 0)) return null;
  // Normalize the unit HERE, not at the call sites — the first caller passed
  // the order's raw 47 (cft) where m³/mt was expected and computed a 739 mt
  // "grain-full" load for a 28,000 dwt hull. Values > 3 can only be cft
  // (the band applies the identical rule).
  const sfM3mt = sf <= 3 ? sf : sf / 35.3147;
  if (sfM3mt <= ratio_m3dwt) return null; // dense cargo — deadweight binds, no cubic cap
  return Math.round((dwt * ratio_m3dwt) / sfM3mt);
}

export function ladenDraftAtLoadM(args: { dwt: number; summer_draft_m: number; load_mt: number; constants_mt: number }): number | null {
  const { dwt, summer_draft_m, load_mt, constants_mt } = args;
  if (!(dwt > 0) || !(summer_draft_m > 0) || !(load_mt >= 0)) return null;
  return Math.round(summer_draft_m * Math.min(1, (load_mt + constants_mt) / dwt) * 100) / 100;
}

/* ─────────────────── X44.3 the laycan basis point ─────────────────── */

export interface DetourRead {
  /** which point her laycan is judged against */
  target: "basis" | "berth";
  detour_nm: number;
  basis: string;
}

/**
 * Has she already passed the gathering point?
 *
 *   detour = d(vessel→basis) + d(basis→berth) − d(vessel→berth)
 *
 * ≈ 0 → the basis lies on her natural path: she is approaching from OUTSIDE
 *       and her obligation is to present at the basis. Judge ETA to basis.
 * large → routing her via the basis would be a backtrack: she is already
 *       inside (up the river, or between basis and berth). The basis is
 *       irrelevant to her. Judge ETA direct to the berth, NEVER via the basis.
 *
 * Pure geometry, so it generalizes with no per-waterway special cases:
 * Sulina for the Danube, Recalada for the Paraná, SW Pass for the
 * Mississippi, Macapá for the Amazon, pilot stations and canal bases.
 */
export function detourTest(args: {
  toBasisNm: number;
  basisToBerthNm: number;
  toBerthNm: number;
  /** beyond this the basis is a backtrack, not a waypoint */
  threshold_nm?: number;
}): DetourRead {
  const threshold = args.threshold_nm ?? 25;
  const detour = Math.round((args.toBasisNm + args.basisToBerthNm - args.toBerthNm) * 10) / 10;
  if (detour <= threshold) {
    return {
      target: "basis", detour_nm: detour,
      basis:
        `the basis point lies on her path (detour ${detour} nm ≤ ${threshold}) — she approaches from seaward, ` +
        "so her laycan obligation is to PRESENT AT THE BASIS; the onward leg to the berth is voyage time, not laycan risk",
    };
  }
  return {
    target: "berth", detour_nm: detour,
    basis:
      `routing her via the basis would backtrack ${detour} nm — she is already INSIDE (past the gathering point), ` +
      "so the basis is irrelevant to her and her laycan is judged DIRECT TO THE BERTH (X44.3: never route an insider back out)",
  };
}

/* ─────────────────── the assembled spec ─────────────────── */

export interface CargoSpec {
  quantity: QuantityRead;
  /** m³/mt, normalized from cft when needed */
  sf_m3mt: number | null;
  /** grain cubic the MINIMUM parcel needs */
  required_cubic_m3: number | null;
  /** the draft the load port actually allows, when the order states one */
  allowed_draft_m: number | null;
  fresh_water: boolean;
  /** the dwt floor implied by the minimum parcel at that draft */
  implied_min_dwt: number | null;
  implied_classes: string[];
  notes: string[];
}

/** cft → m³/mt when the value is written in the cft convention (>3). */
export function sfToM3mt(sf: number | null | undefined): number | null {
  if (sf == null || !(sf > 0)) return null;
  return sf <= 3 ? sf : sf / 35.3147;
}

/**
 * X44.1 step 1 — what does this cargo need? The seat states this before any
 * vessel is filtered, and the desk can correct it.
 */
export function buildCargoSpec(args: {
  qty_mt: number;
  qty_max_mt?: number | null;
  tolerance?: number | null;
  sf?: number | null;
  terms_text?: string | null;
  allowed_draft_m?: number | null;
  fresh_water?: boolean;
}): CargoSpec {
  const notes: string[] = [];
  const quantity = readQuantity(args);
  notes.push(quantity.basis);

  const sf = sfToM3mt(args.sf);
  const requiredCubic = sf != null ? Math.round(quantity.min_mt * sf) : null;
  if (sf != null) {
    notes.push(`SF ${args.sf} → ${sf.toFixed(2)} m³/mt; the ${quantity.min_mt.toLocaleString()} mt minimum needs ≈ ${requiredCubic!.toLocaleString()} m³ grain`);
  } else {
    notes.push("no stowage factor stated — the cubic requirement is UNKNOWN and the spec rests on deadweight alone (ask, never assume)");
  }

  const allowed = args.allowed_draft_m ?? null;
  let impliedMinDwt: number | null = null;
  if (allowed != null) {
    // invert the intake arithmetic at the coaster/handy boundary to find the
    // smallest hull that could lift the minimum at this draft. Iterative
    // because constants are class-dependent.
    for (const c of CLASS_CONSTANTS) {
      const needAtDraft = quantity.min_mt + c.constants_mt;
      // she must have this much deadweight AVAILABLE at the allowed draft
      impliedMinDwt = Math.round(needAtDraft);
      if (needAtDraft < 10_000 && c.cls === "coaster") break;
      if (needAtDraft < 27_000 && c.cls === "handysize") break;
      if (needAtDraft < 65_000 && c.cls === "handymax_supramax") break;
      if (needAtDraft < 100_000 && c.cls === "panamax_kamsarmax") break;
    }
    notes.push(
      `load draft limited to ${allowed} m${args.fresh_water ? " FW" : ""} — a hull qualifies on INTAKE AT THAT DRAFT ≥ ` +
      `${quantity.min_mt.toLocaleString()} mt, not on summer deadweight (X44.2). Summer marks deeper than ${allowed} m are ` +
      "NOT a disqualification: she loads shallower and lifts less.",
    );
  } else {
    impliedMinDwt = quantity.min_mt + classFor(quantity.min_mt * 1.2).constants_mt;
    notes.push("no load-draft limit stated — the floor rests on deadweight plus class constants alone");
  }

  const classes = impliedMinDwt == null ? [] : impliedClasses(impliedMinDwt, quantity.max_mt);
  if (classes.length) notes.push(`implied classes: ${classes.join(", ")}${quantity.max_mt == null ? " and up — the ceiling is open" : ""}`);
  if (quantity.max_mt == null) {
    notes.push("NO UPPER DEADWEIGHT CAP is applied — larger tonnage ranks on economics, never excluded by band (X44.1)");
  }

  return {
    quantity, sf_m3mt: sf, required_cubic_m3: requiredCubic,
    allowed_draft_m: allowed, fresh_water: args.fresh_water === true,
    implied_min_dwt: impliedMinDwt, implied_classes: classes, notes,
  };
}

function impliedClasses(minDwt: number, maxMt: number | null): string[] {
  const out: string[] = [];
  for (const c of CLASS_CONSTANTS) {
    const lo = c.cls === "coaster" ? 0 : c.cls === "handysize" ? 10_000 : c.cls === "handymax_supramax" ? 27_000 : c.cls === "panamax_kamsarmax" ? 65_000 : 100_000;
    const hi = c.cls === "coaster" ? 10_000 : c.cls === "handysize" ? 27_000 : c.cls === "handymax_supramax" ? 65_000 : c.cls === "panamax_kamsarmax" ? 100_000 : Infinity;
    if (hi <= minDwt) continue;                       // too small to lift the floor
    if (maxMt != null && lo > maxMt * 1.6) continue;  // absurdly large for a capped stem
    out.push(c.cls);
  }
  return out;
}

/** The service speed the search geometry should use for this spec (X44.8). */
export function specServiceSpeedKn(spec: CargoSpec): { kn: number; basis: string } {
  const first = spec.implied_classes[0];
  const c = CLASS_CONSTANTS.find((x) => x.cls === first) ?? CLASS_CONSTANTS[2];
  return {
    kn: c.service_speed_kn,
    basis: `${c.service_speed_kn} kn — the ${c.cls} service speed implied by the cargo spec, not a fleet-wide default (X44.8)`,
  };
}
