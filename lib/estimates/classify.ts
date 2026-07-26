/**
 * Edit classification — what a desk's change to an estimate TEACHES.
 *
 * An edit is not just a new number; it is evidence, and which kind decides what
 * it is allowed to change downstream:
 *
 *   source_correction  → our input was wrong        → teaches extraction + sources
 *   vessel_correction  → wrong vessel or spec       → teaches registry + resolver
 *   market_correction  → our market read was wrong  → teaches the cell
 *   preference         → this desk always does this → teaches client_profile
 *   scenario           → a what-if                  → teaches NOTHING
 *
 * THE SCENARIO DISTINCTION IS THE WHOLE POINT. A desk asking "what if bunkers
 * were $700" is exploring, not correcting. Read as a correction it says our
 * bunker price was wrong, and it would poison the assumption-bias priors, the
 * source scoring and eventually the cell. Every other class is recoverable by
 * re-deriving; a scenario silently logged as truth is not, because nothing
 * downstream can tell afterwards that the desk never meant it.
 *
 * Classification is DETERMINISTIC and per-field. It proposes; the desk confirms
 * on the card (`ui`), and an unconfirmed guess is never consumed as ground
 * truth — see `confirmed` on the revision API.
 */

export type EditClass =
  | "source_correction"
  | "vessel_correction"
  | "market_correction"
  | "preference"
  | "scenario";

export interface FieldEdit {
  field: string;
  from: unknown;
  to: unknown;
}

export interface ClassifiedEdit extends FieldEdit {
  edit_class: EditClass;
  /** Why this class, in one line the desk can disagree with. */
  reason: string;
  /** False when the rule was a fallback rather than a match. */
  confident: boolean;
}

/** Fields that describe the SHIP. Changing one means we had the wrong vessel. */
const VESSEL_FIELDS = new Set([
  "imo", "vessel", "vessel_name", "vessel_class", "dwt", "draft_m", "beam_m", "loa_m",
  "cons_sea_mt", "cons_port_mt", "speed_laden_kn", "speed_ballast_kn", "gear", "built",
]);

/** Fields that describe THE MARKET, not our voyage. */
const MARKET_FIELDS = new Set([
  "freight_rate_usd_mt", "hire_usd_day", "market_level", "target_tce_usd_day",
  "bunker_price_usd", "war_risk_ap_pct", "commission_pct",
]);

/** Fields that are how THIS DESK works rather than facts about the deal. */
const PREFERENCE_FIELDS = new Set([
  "target_tce_usd_day_default", "bunkering", "margin_pct", "rounding",
  "display_unit", "default_speed_mode",
]);

/** Fields carrying what we READ from a message — wrong here means we misread. */
const SOURCE_FIELDS = new Set([
  "load_port", "disch_port", "cargo_qty_mt", "laycan_from", "laycan_to",
  "stem_qty", "tolerance", "sf", "terms", "load_rate", "disch_rate",
]);

/**
 * A scenario is declared, never inferred from the value.
 *
 * There is no reliable way to tell "bunkers are actually 700" from "what if
 * bunkers were 700" by looking at the numbers, so the caller must say. Silence
 * is treated as a correction ONLY for fields where a correction is the
 * overwhelmingly common case, and the classification is marked unconfident so
 * the card asks rather than assumes.
 */
export interface ClassifyOptions {
  /** Fields the desk explicitly flagged as exploratory. */
  scenarioFields?: string[];
  /** True when the whole revision is a what-if branch. */
  wholeRevisionIsScenario?: boolean;
}

export function classifyEdit(edit: FieldEdit, opts: ClassifyOptions = {}): ClassifiedEdit {
  const base = edit.field.split(/[.[]/)[0];

  if (opts.wholeRevisionIsScenario || (opts.scenarioFields ?? []).includes(edit.field)) {
    return {
      ...edit,
      edit_class: "scenario",
      reason: "declared by the desk as a what-if — teaches nothing, by design",
      confident: true,
    };
  }

  if (VESSEL_FIELDS.has(base)) {
    return {
      ...edit, edit_class: "vessel_correction",
      reason: `${base} describes the ship, so changing it means we had the wrong vessel or spec`,
      confident: true,
    };
  }
  if (MARKET_FIELDS.has(base)) {
    return {
      ...edit, edit_class: "market_correction",
      reason: `${base} is a market number, so changing it corrects our read of the market`,
      confident: true,
    };
  }
  if (PREFERENCE_FIELDS.has(base)) {
    return {
      ...edit, edit_class: "preference",
      reason: `${base} is how this desk works rather than a fact about the deal`,
      confident: true,
    };
  }
  if (SOURCE_FIELDS.has(base)) {
    return {
      ...edit, edit_class: "source_correction",
      reason: `${base} came from what we read, so changing it says we misread the source`,
      confident: true,
    };
  }

  // Unknown field: the safe default is the class with the narrowest blast
  // radius. A wrong source_correction costs one source's score; a wrong
  // market_correction moves a cell that prices other people's deals.
  return {
    ...edit,
    edit_class: "source_correction",
    reason: `unrecognised field "${edit.field}" — defaulted to the narrowest class; confirm on the card`,
    confident: false,
  };
}

/** Diff two input blobs into typed field edits. Order-stable. */
export function diffInputs(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): FieldEdit[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const out: FieldEdit[] = [];
  for (const k of keys) {
    const a = before[k];
    const b = after[k];
    // Structural compare, so {a:1,b:2} and {b:2,a:1} are not a false edit.
    if (stable(a) === stable(b)) continue;
    out.push({ field: k, from: a ?? null, to: b ?? null });
  }
  return out;
}

function stable(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")}}`;
}

/**
 * Only CONFIRMED, non-scenario corrections are ground truth.
 *
 * The mirror of the fixture-detection guardrail: a low-confidence auto-detection
 * must not become a fact that shapes the next answer. An unconfident guess and a
 * scenario are both excluded, so calibration consumes only what a desk actually
 * asserted.
 */
export function teachableEdits(
  edits: ClassifiedEdit[],
  confirmed: boolean,
): ClassifiedEdit[] {
  if (!confirmed) return [];
  return edits.filter((e) => e.edit_class !== "scenario" && e.confident);
}
