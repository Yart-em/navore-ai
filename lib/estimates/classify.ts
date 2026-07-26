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

/*
 * THE FIELD SETS ARE MATCHED AGAINST LEAF PATHS, NOT TOP-LEVEL KEYS.
 *
 * They were written against the legacy v1 `VoyageInput` (`load_port`, `dwt`,
 * `bunker_price_usd`…), but the Estimate Card sits on voyage-v2, whose blob has
 * nine opaque top-level keys — `meta, v, m, rows, b, c, t, x, e`. The diff only
 * ever emitted those, so `classifyEdit` never saw `v.dwt`, it saw `v`. Every
 * real correction on every real estimate therefore landed as an unrecognised
 * field: `source_correction`, `confident: false`, and `teachableEdits` filters
 * on `confident` — so the entire learning loop was silently dead while the tests
 * (written against v1 names) stayed green.
 *
 * Both vocabularies are kept: v2 is what the card sends, v1 is still the shape
 * the older engine route writes.
 */

/** Fields that describe the SHIP. Changing one means we had the wrong vessel. */
const VESSEL_FIELDS = new Set([
  // v1
  "imo", "vessel", "vessel_name", "vessel_class", "dwt", "draft_m", "beam_m", "loa_m",
  "cons_sea_mt", "cons_port_mt", "speed_laden_kn", "speed_ballast_kn", "gear", "built",
  // v2 — meta.vessel and the whole of `v` and `m` (speed/consumption matrix)
  "meta.vessel", "v", "m",
  "draftDes", "draftAllow", "tpc", "grain", "constants", "fw", "rob",
  "waterDensity", "epl_kn_max", "cii_required_band",
  // The real Matrix keys (voyage-v2 types.ts) — the earlier list was invented
  // and every entry was dead, caught only because the section root `m` happened
  // to cover them.
  "balKnF", "balKnE", "balFoF", "balFoE", "ladKnF", "ladKnE", "ladFoF", "ladFoE",
  "portWorkFo", "portIdleFo", "lsgoSea", "lsgoPort", "curveExp", "expAuto",
]);

/** Fields that describe THE MARKET, not our voyage. */
const MARKET_FIELDS = new Set([
  // v1
  "freight_rate_usd_mt", "hire_usd_day", "market_level",
  "bunker_price_usd", "war_risk_ap_pct",
  // v2 — bunker prices, the freight/hire levels, and the owner's alternative
  "b", "b.pFo", "b.pMgo", "pFo", "pMgo",
  "c.freight", "c.lumpsum", "t.hire", "t.altTce",
  // War-risk AP and the EUA price are traded numbers, and both were reaching
  // SOURCE through their section root — the same "one concept, two planes"
  // split the PREFERENCE comment condemns, reintroduced by the v2 rollout.
  "x.warAp", "warAp", "e.eua", "eua", "e.eurUsd", "eurUsd",
]);

/**
 * Fields that are how THIS DESK works rather than facts about the deal.
 *
 * `target_tce_usd_day` moved here from MARKET. A desk's target TCE is what THIS
 * desk wants to earn — the engine documents it as the input to its own breakeven
 * — not a read of what the market pays. Treated as a market correction, raising
 * your own hurdle rate silently moved a cell that prices other desks' deals. The
 * split was arbitrary too: `target_tce_usd_day_default` was already a preference,
 * so the same concept taught the market or the profile depending on a suffix.
 */
const PREFERENCE_FIELDS = new Set([
  "target_tce_usd_day", "target_tce_usd_day_default", "bunkering", "margin_pct",
  "rounding", "display_unit", "default_speed_mode",
  // v2
  "meta.name", "fx_ccy", "t.recvPct", "t.bankDays",
]);

/**
 * Fields carrying what we READ from a message — wrong here means we misread.
 *
 * Commission belongs here, not in MARKET: address commission and brokerage are
 * TERMS OF THE DEAL, read out of the recap, not an observation of the market.
 */
const SOURCE_FIELDS = new Set([
  // v1
  "load_port", "disch_port", "cargo_qty_mt", "laycan_from", "laycan_to",
  "stem_qty", "tolerance", "sf", "terms", "load_rate", "disch_rate", "commission_pct",
  // v2 — itinerary, commercial terms, hire terms, transit/security, emissions
  "rows", "c", "t", "x", "e", "meta", "flags",
  "meta.seat", "meta.trip", "meta.dely", "meta.delyPort", "meta.redelPort",
  // Stowage factor is a property of the CARGO, read from the order — it sits
  // under `v` in the v2 blob and was being classified as a vessel spec.
  "v.sf",
  "c.qty", "c.basis", "c.addcom", "c.brokerage", "c.ftax",
  "addcom", "brokerage", "ftax", "qty", "basis",
  "canal", "crewWar", "guards", "otherSec",
  // Itinerary leaves — reachable now that same-length arrays diff positionally.
  // v1 carried `load_port`/`disch_port`/`load_rate`/`disch_rate`; the v2 rollout
  // dropped their equivalents and nothing replaced them.
  "rows.port", "rows.unlocode", "rows.fn", "rows.nm", "rows.rate", "rows.terms",
  "rows.da", "rows.days", "rows.pdays", "rows.qty", "rows.factor",
  "port", "unlocode", "fn", "nm", "da", "pdays", "factor",
  // Owner-side hire terms: read out of the recap, not observed in the market.
  // These were simply absent, so nine of thirteen HireTerms leaves fell back to
  // the section and could never teach — a pure omission, not a judgement.
  "t.bonus", "t.acHire", "t.cve", "t.ilohc", "t.surveys", "t.insDay", "t.wxr",
  "t.misc", "t.opexOwner",
  "bonus", "acHire", "cve", "ilohc", "surveys", "insDay", "wxr", "misc", "opexOwner",
  // Emissions inputs that are regulatory facts about the voyage, not prices.
  // (`e.eua` and `e.eurUsd` are traded and stay in MARKET.)
  "e.uplift", "e.ghgi", "e.ghgTarget", "e.fuelEuPool",
  "uplift", "ghgi", "ghgTarget", "fuelEuPool",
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

/**
 * The names a path may be recognised by, most specific first.
 *
 * `rows[2].port` is tried as `rows[2].port`, `rows.port`, `port`, then `rows`.
 * Without the array-index fold, every leg of an itinerary would be a distinct
 * unrecognised field; without the container fallback, a v2 blob whose leaves are
 * not individually listed would still be classified by the section it sits in
 * rather than defaulting to a guess.
 */
/**
 * The v2 section containers.
 *
 * A match on one of these is a match on a WHOLE SECTION, and that is a guess
 * whatever the path looked like — which is the correction that matters here. The
 * first attempt asked "was the match on the root of a dotted path", and
 * `diffInputs` emits a BARE section name constantly: always for arrays, and for
 * any section that was previously null or absent. So the net fired on the honest
 * deep path (`t.opexOwner`) and not on the opaque shallow one (`b`, `rows`) —
 * exactly inverted, with `b` teaching the market cell off nothing but "the
 * bunkers section appeared".
 */
const SECTION_NAMES = new Set([
  "meta", "v", "m", "rows", "b", "c", "t", "x", "e", "flags",
]);

interface Candidates {
  names: string[];
  /** The bare leaf, when one is usable. A match on it is only as good as the depth. */
  leaf: string | null;
  /** Dotted segments after index folding. The v2 schema is two deep; more is not it. */
  depth: number;
}

function candidateNames(field: string): Candidates {
  const generic = field.replace(/\[\d+\]/g, "");
  const parts = generic.split(".");
  const leaf = parts[parts.length - 1] ?? generic;
  const root = parts[0] ?? generic;
  const twoDeep = parts.slice(0, 2).join(".");

  // A SECTION-LETTER LEAF IS NOT A LEAF. The v2 sections are single letters, so
  // the leaf of `flags.b` is `b` — the bunker section — and matching on it made
  // a desk marking that family's PROVENANCE teach the market cell a new price.
  // Dropping one-character leaves is what lets the real leaves (`dwt`, `canal`,
  // `balKnF`) be matched ahead of the section root, which is the only reason
  // the thirty leaf entries below are not dead.
  const usableLeaf = parts.length === 1 || leaf.length > 1 ? leaf : null;

  return {
    names: [...new Set([field, generic, twoDeep, usableLeaf, root])]
      .filter((n): n is string => Boolean(n)),
    leaf: usableLeaf,
    depth: parts.length,
  };
}

/**
 * How deep a path may be before a BARE LEAF match on it is a coincidence.
 *
 * The v2 blob is two levels: `b.pFo`, `meta.vessel`, `rows[0].port` (folded to
 * `rows.port`). Nothing legitimate is deeper. So a path of six or thirteen
 * segments whose last word happens to be `dwt` is not the deadweight — it is an
 * opaque blob that ended on a common word, and `stable()`'s depth cap makes
 * exactly those paths reachable.
 */
const MAX_FIELD_PATH_DEPTH = 2;

/**
 * The sets, in blast-radius order.
 *
 * A name must appear in exactly ONE of them — `tests/estimate-revisions.test.ts`
 * asserts it. The comment used to say "the narrowest wins a tie" while the order
 * gives MARKET priority over SOURCE, so the WIDEST won: `warAp` sat in both and
 * its SOURCE entry was simply dead. An overlap is never a tie to be resolved by
 * ordering, it is two answers to one question.
 */
const CLASS_SETS: [Set<string>, EditClass, (n: string) => string][] = [
  [VESSEL_FIELDS, "vessel_correction",
    (n) => `${n} describes the ship, so changing it means we had the wrong vessel or spec`],
  [MARKET_FIELDS, "market_correction",
    (n) => `${n} is a market number, so changing it corrects our read of the market`],
  [PREFERENCE_FIELDS, "preference",
    (n) => `${n} is how this desk works rather than a fact about the deal`],
  [SOURCE_FIELDS, "source_correction",
    (n) => `${n} came from what we read, so changing it says we misread the source`],
];

/** Is this dotted path one the field sets actually name? */
function knownFieldName(name: string): boolean {
  return CLASS_SETS.some(([set]) => set.has(name));
}

/** Every name, with the classes claiming it. Used to assert the sets are disjoint. */
export function overlappingFieldNames(): Record<string, EditClass[]> {
  const seen = new Map<string, EditClass[]>();
  for (const [set, cls] of CLASS_SETS) {
    for (const name of set) seen.set(name, [...(seen.get(name) ?? []), cls]);
  }
  const out: Record<string, EditClass[]> = {};
  for (const [name, classes] of seen) if (classes.length > 1) out[name] = classes;
  return out;
}

export function classifyEdit(edit: FieldEdit, opts: ClassifyOptions = {}): ClassifiedEdit {
  const { names, leaf, depth } = candidateNames(edit.field);

  // Matched against the SAME candidate names the classes use. Declaring
  // `b.pFo` a what-if while the diff emitted `b` meant the declaration silently
  // missed and the desk's explicit "this is exploratory" was recorded as an
  // asserted, teachable correction — the exact poisoning this class exists to
  // prevent, reached by using the feature correctly.
  // Matched in BOTH directions of specificity.
  //
  // The declaration was compared only against names derived from the EMITTED
  // field, so a declaration more specific than what the diff emitted was
  // dropped: `diffInputs` emits the container whenever a section was previously
  // null or absent (and always for arrays), so declaring `b.pFo` exploratory
  // while the diff emitted `b` silently missed — and the desk's explicit "this
  // is a what-if" was stored as a confident, teachable market_correction, the
  // class this file says "moves a cell that prices other desks' deals".
  const declared = opts.scenarioFields ?? [];
  // A DECLARATION COVERS ITS OWN PATH, NOT ITS SECTION.
  //
  // Matching the declaration against every candidate name — which includes the
  // bare section root — meant any what-if silenced everything beside it:
  // declaring `b.pFo` exploratory also silenced a real `b.pMgo` correction, and
  // declaring `t.recvPct` (a preference) silenced `t.hire`, a market correction
  // that moves a cell pricing other desks' deals. A desk exploring one number
  // must not mute the corrections it makes in the same breath.
  //
  // Only the two prefix relations count, and they are the two that mean
  // something: the declaration IS the field, or one contains the other because
  // the diff emitted a container the desk named inside (or vice versa).
  //
  // Indices are honoured when the desk gives them: `rows[0].port` declares that
  // leg, `rows.port` declares the port on every leg. Stripping unconditionally
  // would make one leg's what-if silence the others.
  const fieldRaw = edit.field;
  const fieldGeneric = fieldRaw.replace(/\[\d+\]/g, "");

  /**
   * How well a declaration covers this edit.
   *
   *   "exact"   — the declaration IS the field, or CONTAINS it. The desk said
   *               this, and nothing else is being silenced.
   *   "partial" — the declaration sits INSIDE the field. The desk named one
   *               leaf as exploratory and the diff could only report the whole
   *               section around it, because the section was previously null,
   *               absent, or an array of a different length.
   *
   * Partial coverage still counts as a scenario, and that direction is
   * deliberate: recording a declared what-if as a correction is the one failure
   * this file says is unrecoverable, while over-silencing merely under-teaches.
   * But it is NOT confident — the section may hold a real correction beside the
   * what-if — so the card asks instead of assuming.
   */
  const relation = (d: string, f: string): "exact" | "partial" | null =>
    d === f || f.startsWith(`${d}.`) ? "exact"
      : d.startsWith(`${f}.`) ? "partial"
        : null;
  const hasIndex = (p: string) => /\[\d+\]/.test(p);

  const coverageOf = (raw: string): "exact" | "partial" | null => {
    const direct = relation(raw, fieldRaw);
    if (direct) return direct;
    const d = raw.replace(/\[\d+\]/g, "");
    // A BARE LEAF is a legitimate shorthand — a desk writes `pFo`, not
    // `b.pFo`. Safe because a leaf names one field: `pFo` cannot reach `pMgo`,
    // which is the whole failure being fixed here.
    const fieldLeaf = fieldGeneric.split(".").pop();
    if (!raw.includes(".") && raw === fieldLeaf) return "exact";
    // And the shorthand against a CONTAINER, which is the same case `b.pFo`
    // against `b` already handles — the diff emits the section whenever it was
    // previously null or absent, so a desk writing `pFo` hit exactly the shape
    // the dotted form was fixed for and fell through it. Twin one, twin two.
    //
    // Only where the leaf is a KNOWN member of that section: `pFo` covering a
    // bare `v` would be a what-if about bunkers silencing a vessel correction,
    // which is the over-match this whole block was written to remove. Partial,
    // for the same reason the dotted form is.
    if (!raw.includes(".") && !fieldGeneric.includes(".") && knownFieldName(`${fieldGeneric}.${raw}`)) {
      return "partial";
    }
    // An index-free declaration speaks about that leaf on every element.
    if (!hasIndex(raw)) return relation(d, fieldGeneric);
    // An INDEXED declaration against a CONTAINER field: the diff emitted the
    // whole array (a length change) and the desk named a leg inside it. Still
    // that desk's what-if, so it counts — but only against the container, never
    // against a sibling leg, which is what comparing generics both ways would
    // have done. And it is partial by construction: one leg was declared, the
    // whole itinerary is what changed.
    return !hasIndex(fieldRaw) && d.startsWith(`${fieldRaw}.`) ? "partial" : null;
  };

  let coverage: "exact" | "partial" | null = null;
  for (const raw of declared) {
    const c = coverageOf(raw);
    if (c === "exact") { coverage = "exact"; break; }
    if (c === "partial") coverage = "partial";
  }

  if (opts.wholeRevisionIsScenario || coverage !== null) {
    const partial = !opts.wholeRevisionIsScenario && coverage === "partial";
    return {
      ...edit,
      edit_class: "scenario",
      reason: partial
        ? `the desk declared a what-if inside \`${edit.field}\`, and the diff could only ` +
          `report the whole of it — treated as exploratory, because recording a declared ` +
          `what-if as truth is the one mistake that cannot be undone, but the rest of this ` +
          `section may be a real correction`
        : "declared by the desk as a what-if — teaches nothing, by design",
      confident: !partial,
    };
  }

  // CANDIDATE-MAJOR, not set-major.
  //
  // Checking each set against every candidate let a LEAF match in an earlier
  // set beat a ROOT match in a later one — `flags.b` matched MARKET on `b`
  // before SOURCE could match on `flags`. Specificity has to win over class
  // ordering, so the most specific name that matches anything decides.
  for (const name of names) {
    for (const [set, cls, reason] of CLASS_SETS) {
      if (!set.has(name)) continue;

      // A MATCH ON A SECTION IS A GUESS, and is marked as one.
      //
      // Every v2 section is in a set and the section is always a candidate, so
      // every real path matched something — which made `confident: false`
      // unreachable and the "confirm on the card" safety net dead code, exactly
      // where it was needed most. Knowing the SECTION is a useful default for
      // what to show; it is not grounds to teach calibration, whether the path
      // that got there was `t.opexOwner` or a bare `b`.
      const guessedFromSection = SECTION_NAMES.has(name);

      // A BARE LEAF DEEP IN A BLOB IS A COINCIDENCE, NOT A FIELD.
      //
      // `stable()`'s depth cap makes the diff emit paths of arbitrary length,
      // and the last segment of one can be any word — including a recognised
      // one. `v.a.b.…k.dwt` matched `dwt` and classified
      // `vessel_correction, confident: true`, so an opaque blob that happened to
      // end on a common word taught the vessel registry.
      //
      // The first attempt at this guard tested whether the VALUE was an object,
      // which is a different question and answered neither half: the same path
      // with a SCALAR at the cap was confident again, and a first-time fill of a
      // legitimate object-valued leaf (`v.rob`, `v.constants`) — two segments,
      // perfectly narrow — stopped teaching. Depth is what the defect was about,
      // so depth is what is measured.
      const guessedFromDeepLeaf = name === leaf && depth > MAX_FIELD_PATH_DEPTH;
      const confident = !guessedFromSection && !guessedFromDeepLeaf;

      return {
        ...edit,
        edit_class: cls,
        reason: guessedFromSection
          ? `"${edit.field}" is not a field we recognise; classified from its section ` +
            `"${name}" — ${reason(name)}. Confirm on the card before this teaches anything.`
          : guessedFromDeepLeaf
            ? `"${edit.field}" is ${depth} levels deep and only its last segment "${name}" is ` +
              `recognised — ${reason(name)}. At that depth the match is a coincidence, so ` +
              `confirm on the card before this teaches anything.`
            : reason(name),
        confident,
      };
    }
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

/** How deep a nested blob may be walked before it is treated as opaque. */
const MAX_DEPTH = 12;

/**
 * Diff two input blobs into typed field edits, to the LEAF. Order-stable.
 *
 * Emitting only top-level keys made every v2 edit unclassifiable (see the note
 * on the field sets). Leaves also make the record honest: `{"v":"…"}` says the
 * vessel section changed, `{"v.dwt":"…"}` says the deadweight was corrected, and
 * only the second is something calibration can learn from.
 *
 * Arrays are compared whole rather than per-index. In an itinerary, position IS
 * meaning — inserting a leg shifts every later one — so a positional diff would
 * report a dozen edits for one insertion.
 */
export function diffInputs(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): FieldEdit[] {
  const out: FieldEdit[] = [];
  walk(before, after, "", 0, out);
  return out;
}

function walk(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  prefix: string,
  depth: number,
  out: FieldEdit[],
): void {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const k of keys) {
    const av = a[k];
    const bv = b[k];
    const path = prefix ? `${prefix}.${k}` : k;
    // Structural compare, so {a:1,b:2} and {b:2,a:1} are not a false edit.
    if (stable(av) === stable(bv)) continue;
    // An absent key and an explicit null both mean "no value", and v2 blobs
    // carry optional fields as explicit nulls. Reporting the transition emitted
    // an edit whose `from` and `to` were BOTH null — a confident, teachable
    // `market_correction` that changed nothing, written into `corrections`.
    if (isNullish(av) && isNullish(bv)) continue;
    // ARRAYS OF THE SAME LENGTH ARE DIFFED POSITIONALLY.
    //
    // Comparing them whole meant EVERY itinerary edit emitted a bare `rows` —
    // a section, therefore a guess, therefore unteachable. So a desk correcting
    // a load port, the single commonest correction there is, could never teach
    // anything, and all fourteen `ItineraryRow` leaves were unreachable no
    // matter how many names the field sets carried.
    //
    // The length guard is what makes position safe to trust: inserting a leg
    // shifts every later one, and a positional diff would then report a dozen
    // edits for one insertion. Equal lengths mean nothing was inserted or
    // removed, so index N really is the same leg on both sides. Unequal lengths
    // fall back to the whole array, which is honest about not knowing.
    const sameLengthArrays =
      Array.isArray(av) && Array.isArray(bv) && av.length === bv.length;
    if (sameLengthArrays && depth < MAX_DEPTH) {
      for (let i = 0; i < (av as unknown[]).length; i++) {
        const ai = (av as unknown[])[i];
        const bi = (bv as unknown[])[i];
        if (stable(ai) === stable(bi)) continue;
        // The same null-pair guard the top level has. It was written there with
        // a comment explaining why — an absent value and an explicit null both
        // mean "no value", and reporting the transition emits a confident,
        // teachable edit whose `from` and `to` are BOTH null — and then this
        // branch was added without it. A rule that holds at one level and not
        // the level below is the shape this loop keeps finding.
        if (isNullish(ai) && isNullish(bi)) continue;
        if (isPlainObject(ai) && isPlainObject(bi)) {
          walk(ai as Record<string, unknown>, bi as Record<string, unknown>,
            `${path}[${i}]`, depth + 1, out);
        } else {
          out.push({ field: `${path}[${i}]`, from: ai ?? null, to: bi ?? null });
        }
      }
      continue;
    }

    const descend =
      depth < MAX_DEPTH &&
      isPlainObject(av) && isPlainObject(bv);
    if (descend) {
      walk(av as Record<string, unknown>, bv as Record<string, unknown>, path, depth + 1, out);
    } else {
      out.push({ field: path, from: av ?? null, to: bv ?? null });
    }
  }
}

const isNullish = (v: unknown): boolean => v === null || v === undefined;

const isPlainObject = (v: unknown): boolean =>
  typeof v === "object" && v !== null && !Array.isArray(v) &&
  Object.prototype.toString.call(v) === "[object Object]";

/**
 * A canonical, key-order-independent rendering of a value.
 *
 * Every branch here is a miss it used to have. `Object.keys(new Date())` is
 * empty, so EVERY date serialised to `{}` and a laycan change from August to
 * December was zero edits; anything with a `toJSON` (Decimal, moment) did the
 * same. `JSON.stringify(NaN)` is `"null"`, so `null → NaN` and `NaN → Infinity`
 * were invisible, as was `0 → -0`. And a removed key compared equal to an
 * explicit `null`, so deleting a field was not an edit.
 *
 * The depth cap is a crash guard: this recurses, and a 5,000-deep blob from an
 * unvalidated request body overflowed the stack into an opaque 500.
 *
 * BUT THE CAP MUST NOT MAKE TWO DIFFERENT VALUES EQUAL. It returned a constant
 * ` deep`, so every subtree past the cap compared identical to every other
 * one and `walk` skipped it: a change nested twelve deep produced ZERO edits,
 * not an unconfident one. That converts a crash guard into a silent total miss,
 * which is the outcome this whole module exists to rule out — a desk's
 * correction vanishing without anything saying so.
 *
 * Past the cap it hands off to `JSON.stringify`, which is native and does not
 * consume this recursion's stack frames, and falls back to the constant only if
 * even that gives up. Key order stops being normalised down there, so a
 * reordered deep object can read as an edit — but what the diff emits for it is
 * a whole SUBTREE, and `classifyEdit` marks any subtree-valued edit
 * `confident: false`, so it cannot teach. An unteachable false edit is visible
 * and arguable; a silent miss is neither.
 *
 * That was asserted here before it was true: the claim was that a deep field
 * "is not in any field set", but the sets are matched on the LEAF NAME, so
 * `v.a.b.…k.dwt` matched `dwt` and went to calibration as a confident
 * vessel_correction whose values were objects. The guard is in `classifyEdit`
 * now, where it can hold.
 */
function stable(v: unknown, depth = 0): string {
  if (v === undefined) return "\u0000undefined";
  if (v === null) return "null";
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "\u0000NaN";
    if (!Number.isFinite(v)) return v > 0 ? "\u0000Inf" : "\u0000-Inf";
    if (Object.is(v, -0)) return "\u0000-0";
    return String(v);
  }
  if (typeof v !== "object") return JSON.stringify(v);
  if (depth >= MAX_DEPTH) {
    try {
      return `\u0000deep(${JSON.stringify(v)})`;
    } catch {
      // Circular, or deep enough that even the native serialiser gives up. Two
      // distinct values collapse together again here — the old behaviour — but
      // only in the case where nothing else is available.
      return "\u0000deep(unrenderable)";
    }
  }
  if (v instanceof Date) return `\u0000Date(${v.getTime()})`;
  const withJson = v as { toJSON?: () => unknown };
  if (typeof withJson.toJSON === "function") {
    return `\u0000json(${stable(withJson.toJSON(), depth + 1)})`;
  }
  if (Array.isArray(v)) return `[${v.map((x) => stable(x, depth + 1)).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort()
    .map((k) => `${JSON.stringify(k)}:${stable(o[k], depth + 1)}`).join(",")}}`;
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
