import { riverSegment } from "@/lib/engine/routing/river-segments";
import { intake } from "@/lib/engine/voyage-v2/engine";
import type { EstimateInput } from "@/lib/engine/voyage-v2/types";
import { ecsa, suez, baltic } from "@/lib/engine/voyage-v2/fixtures";

/**
 * X19 — draft-limited intake as a first-class matching & pricing input
 * (2026-07-29). A 30k handysize is not "unfit" for the Ukrainian Danube —
 * she is fit AT ~12–15,000 mt, because the Sulina bar (~7.2 m) binds her
 * draft far below summer marks. Class or DWT alone answers the wrong
 * question; the right one is "how much can she actually lift on THIS
 * itinerary?" — and the answer changes both the shortlist and the money.
 *
 * The math is voyage-v2's own intake() (§2.2: draft/TPC deduction,
 * salinity/DWA, bunkers+FW+constants, grain volume) — never a re-derivation.
 * The matching layer's job is only the CHAIN: the most restrictive draft
 * across load port, discharge port, and river/canal legs.
 */

/** The Sulina bar's controlling depth for SEA-GOING hulls, metres (X19
 *  scenario datum, advisory). Distinct from the X13.4 river-segment cap of
 *  4.7 m — that cap is the SEA-RIVER CLASS design limit (their summer
 *  marks), not the channel depth; ocean hulls transit the bar to ~7.2 m.
 *  X19.4: a living datum — until the AFDJ notices land in the X17.2
 *  whitelist, the value is a constant and says so in every constraint line. */
export const SULINA_BAR_DRAFT_M = 7.2;

/** Brackish Danube water for the DWA correction on river legs (assumed). */
export const RIVER_WATER_DENSITY = 1.005;

/** Sea-river/coaster class strings — the X13.4 4.7 m class cap is THEIRS. */
export const SEA_RIVER_CLASSES = new Set(["sea_river", "coaster", "river_sea"]);

/** Ballast draft as a fraction of summer marks (the X14.2 classifier ratio). */
export const BALLAST_DRAFT_RATIO = 0.65;

export interface DraftRestriction {
  draft_m: number;
  /** the binding constraint, verbatim for the shortlist ("Sulina bar 7.2 m (advisory constant, X19.4 pending AFDJ)") */
  label: string;
  /** a river/binding leg — drives the brackish-density DWA correction */
  river: boolean;
  /** where the number came from — freshness rides the constraint line */
  source: "river_bar" | "river_class_cap" | "port_register" | "requirement";
  /** X19.4: static register values are not a living datum — flag, never hide */
  stale_note: string | null;
}


/**
 * The most restrictive draft over the itinerary chain. `portDraft` looks up
 * the register value (DB ports.max_draft_m); river legs bind at the gateway
 * bar for ocean hulls and at the X13.4 class cap for sea-river classes.
 * Returns null when nothing in the chain restricts (design draft governs).
 */
export function restrictiveDraft(
  chain: { code: string | null | undefined; leg: "load" | "disch" }[],
  opts: { portDraft?: (code: string) => number | null; vesselClass?: string | null; requirementCap?: number | null },
): DraftRestriction | null {
  let best: DraftRestriction | null = null;
  const take = (r: DraftRestriction | null) => {
    if (r && (best == null || r.draft_m < best.draft_m)) best = r;
  };

  for (const { code, leg } of chain) {
    if (!code) continue;
    const river = riverSegment(code);
    if (river) {
      if (opts.vesselClass && SEA_RIVER_CLASSES.has(opts.vesselClass.toLowerCase())) {
        take({
          draft_m: river.draft_cap_m,
          label: `${river.name} sea-river class cap ${river.draft_cap_m} m (X13.4)`,
          river: true, source: "river_class_cap",
          stale_note: null,
        });
      } else {
        // an ocean hull on a river leg binds at the gateway bar (X19) — the
        // 4.7 m class cap does not apply to her; the bar is the channel
        take({
          draft_m: SULINA_BAR_DRAFT_M,
          label: `Sulina bar ${SULINA_BAR_DRAFT_M} m (${leg} on the Danube river system; advisory constant until AFDJ notices land, X19.4)`,
          river: true, source: "river_bar",
          stale_note: null,
        });
      }
      continue;
    }
    const reg = opts.portDraft?.(code);
    if (reg != null) {
      take({
        draft_m: reg,
        label: `${code} register max draft ${reg} m`,
        river: false, source: "port_register",
        stale_note: "static register value — not a living datum (X19.4 lane pending); freshness unknown",
      });
    }
  }
  if (opts.requirementCap != null) {
    take({
      draft_m: opts.requirementCap,
      label: `requirement draft cap ${opts.requirementCap} m`,
      river: false, source: "requirement",
      stale_note: null,
    });
  }
  return best;
}

const CLASS_PRESET: Record<string, () => EstimateInput> = {
  supramax: ecsa, ultramax: suez, panamax: suez, kamsarmax: suez, handysize: baltic,
};

/** X42.19(b): the class-typical dwt the pricing stage ASSUMES for an
 *  unverified hull (the same preset table the intake/estimate path uses,
 *  supramax default included). Exported so the funnel's spec stage can check
 *  the assumption against the order's band BEFORE pricing ranks it — an
 *  assumption that violates the ask excludes-with-flag, never ranks first. */
export function classTypicalDwt(vesselClass: string | null | undefined): number {
  const cls = (vesselClass ?? "supramax").toLowerCase();
  return (CLASS_PRESET[cls] ?? ecsa)().v.dwt;
}

export interface LiftableResult {
  /** what she actually lifts on this itinerary, mt */
  liftable_mt: number;
  /** the binding constraint, verbatim — "intake draft-bound at 12,800 mt by Sulina bar 7.2 m" */
  constraint: string;
  bound_by: "draft" | "deadweight" | "stowage" | "dwt";
  assumed: string[];
  stale_note: string | null;
}

/**
 * Liftable intake for ONE candidate on ONE chain. Particulars fall back to
 * the class preset (named assumed) — the funnel screens, the estimate card
 * prices; only real particulars must reach the card.
 */
export function liftableIntake(
  vessel: { dwt: number | null; draft_m: number | null; vessel_class?: string | null; tpc?: number | null; grain?: number | null; sf?: number | null },
  restriction: DraftRestriction | null,
  stowageFactor?: number | null,
): LiftableResult {
  const assumed: string[] = [];
  const cls = (vessel.vessel_class ?? "supramax").toLowerCase();
  const preset = (CLASS_PRESET[cls] ?? ecsa)();
  if (!CLASS_PRESET[cls]) assumed.push(`no preset for class "${cls}" — supramax particulars (assumed)`);
  const dwt = vessel.dwt ?? preset.v.dwt;
  if (vessel.dwt == null) assumed.push(`dwt unverified — class-typical ${preset.v.dwt} (assumed)`);
  else if (Math.abs(dwt - preset.v.dwt) / preset.v.dwt > 0.15) {
    // the preset's TPC/constants belong to a DIFFERENT-sized ship — the
    // deduction error is a few % either way, and it says so (bounty: a false
    // part-fit is a real screening lie)
    assumed.push(`particulars from the ${cls} preset (${preset.v.dwt.toLocaleString()} dwt basis) applied to a ${dwt.toLocaleString()} dwt candidate — TPC-derived figures approximate (X19)`);
  }

  const draftAllow = restriction?.draft_m ?? preset.v.draftDes;
  const draftDes = vessel.draft_m ?? preset.v.draftDes;
  // DWA applies when the draft MARK binds (submerged to a bar in brackish
  // water, she displaces less). At her own summer marks the dwt is what it
  // is — correcting it would understate every sea-river vessel on her own
  // river (bounty: a 6k coaster "lost" 2% of her dwt to nothing).
  const draftBinds = draftAllow < draftDes;
  const st: EstimateInput = {
    ...preset,
    v: {
      ...preset.v,
      dwt,
      draftDes,
      draftAllow,
      tpc: vessel.tpc ?? preset.v.tpc,
      grain: vessel.grain ?? preset.v.grain,
      sf: stowageFactor ?? vessel.sf ?? 0,
      waterDensity: draftBinds && restriction?.river ? RIVER_WATER_DENSITY : 1.025,
    },
    c: { ...preset.c, qty: 0 },
  } as EstimateInput;
  if (restriction == null) assumed.push("no chain restriction — design draft (assumed)");
  if (draftBinds && restriction?.river) assumed.push(`brackish DWA at ${RIVER_WATER_DENSITY} t/m³ on the river leg (assumed)`);
  if ((stowageFactor ?? vessel.sf) == null) assumed.push("stowage volume unchecked — no SF given");

  const ik = intake(st);
  const max = Math.round(ik.max);
  const boundBy = restriction && draftAllow < draftDes
    ? "draft"
    : ik.avail < ik.vol ? "deadweight" : (ik.vol < Infinity ? "stowage" : "dwt");
  const constraint = boundBy === "draft"
    ? `intake draft-bound at ${max.toLocaleString()} mt by ${restriction!.label}`
    : `intake ${max.toLocaleString()} mt — bound by ${ik.binding}`;
  return { liftable_mt: max, constraint, bound_by: boundBy, assumed, stale_note: restriction?.stale_note ?? null };
}
