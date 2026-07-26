/**
 * Typed compaction + the conservation check (SOW F14).
 *
 * Compaction here is **extraction into a closed schema**, not summarisation.
 * The difference is the entire safety argument: a re-summarised paragraph can
 * quietly lose "charterer needs max age 15" and nothing downstream can tell
 * that from the desk never having said it. Extraction into named slots cannot —
 * a slot is either filled or visibly empty, and filled slots are append-only.
 *
 * No LLM runs here. Compaction is the one step that must be reproducible and
 * auditable, so it is deterministic code with content-addressed ids: compacting
 * the same turn twice yields the same item id, which makes the whole operation
 * idempotent rather than duplicate-generating.
 *
 * THE CONSERVATION CHECK is the fail-safe. Before a turn is folded away, every
 * salient thing in it must be shown to survive somewhere — in typed state, in a
 * referenced artifact, or as an explicitly droppable class. Anything we cannot
 * account for means the turn is NOT folded and stays verbatim. The bias is
 * deliberate and one-directional: when unsure, don't compress.
 */

import { createHash } from "crypto";
import type {
  ChatMessage, Commitment, Constraint, Decision, Entity,
  OpenQuestion, StageOutcome, StateSource, ThreadState,
} from "./types";

export const COMPACTOR_VERSION = "compaction-v1.0";

// ---------------------------------------------------------------------------
// Deterministic ids
// ---------------------------------------------------------------------------

/**
 * Content-addressed item id. Same thread + slot + text ⇒ same id, so re-running
 * compaction is idempotent and an item restated in a later turn merges rather
 * than duplicating.
 */
function itemId(prefix: string, threadId: string, slot: string, text: string): string {
  const h = createHash("sha256")
    .update(`${threadId}|${slot}|${normalize(text)}`)
    .digest("hex")
    .slice(0, 16);
  return `${prefix}_${h}`;
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Extraction patterns — the closed schema
// ---------------------------------------------------------------------------

/**
 * Sentence splitter that respects the shipping shorthand desks actually write.
 *
 * "abt. 56,800 dwt, 12.5 kn" must stay one sentence: a naive split on "." cuts
 * a constraint in half before it is ever classified, and half a constraint is
 * exactly the silent loss this module exists to prevent.
 *
 * Periods that are NOT sentence ends are swapped for a sentinel, the split
 * happens, then the sentinel is restored — so each returned sentence is
 * byte-identical to its slice of the input.
 */
const DOT_SENTINEL = "\u0000";

/**
 * Upper bound on a single message before extraction.
 *
 * Chat content is user-supplied and unbounded, and everything downstream —
 * sentence splitting, several regex passes per sentence, the conservation scan —
 * is linear-or-worse in its length. Truncating here would be the very
 * character-slice bug this module exists to avoid, so the cap is enforced by
 * REJECTION at the API edge (app/api/chat/turn) and this constant is the one
 * shared definition of "too long to accept".
 */
export const MAX_MESSAGE_CHARS = 100_000;

export function splitSentences(text: string): string[] {
  // The sentinel must not already occur in the input, or restoring it would
  // rewrite the user's own bytes into periods. NUL carries no meaning in chat,
  // so dropping it is lossless in practice and keeps mask/unmask exact.
  const clean = text.includes(DOT_SENTINEL) ? text.split(DOT_SENTINEL).join("") : text;

  const masked = clean
    .replace(/(\d)\.(\d)/g, `$1${DOT_SENTINEL}$2`)                                    // decimals: 12.5
    .replace(/\b(abt|approx|no|mv|m\/v|mt|m\/t|st|ca|est)\./gi, `$1${DOT_SENTINEL}`); // abbrevs

  return masked
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.split(DOT_SENTINEL).join(".").trim())
    .filter((s) => s.length > 0);
}

/**
 * Constraint vocabulary, widened from a measured 89% miss rate on real desk
 * phrasing. Every term below was a live miss: "cannot exceed 14m draft",
 * "owners want 15k dop", "keep it under 60 days", "strictly no vessels over
 * 18 yrs", "charterers stipulate SHINC", "beam limit 32.2m".
 *
 * A miss is not silent — the conservation check keeps the turn verbatim — but
 * every miss costs window budget, so recall here is what keeps the thread lean.
 */
const CONSTRAINT_RE =
  /\b(max|maximum|min|minimum|no more than|no less than|at least|at most|not older than|needs?|requires?|must|only if|subject to|no worse than|exceeds?|cap(?:ped)?|limit(?:ed|s)?|over|under|below|above|firm|wants?|insists?|stipulates?|excludes?|refuses?|declines?|won'?t accept|can'?t|cannot|will not accept|strictly|only\b|range\b|older than|younger than|no (?:ice|grabs?|vessels?|worse|older)|nothing (?:older|less|more)|tolerance)\b/i;
const COMMITMENT_RE =
  /\b(i'?ll|i will|we'?ll|we will|i'?m going to|we'?re going to|(?:will |am |i |we )?(?:revert|reverting|send|sending|com(?:e|ing) back|confirm(?:ing)?|check(?:ing)?|get(?:ting)?)\b|on it\b|by (today|tomorrow|eod|cob|end of day))/i;
/**
 * Decision vocabulary. The terse forms matter most: "subs lifted" and "owners
 * decline the last counter" close or kill a fixture, and both were silently
 * folded away by the first-person-plural-only pattern this replaces.
 */
// "final:" is spelled out separately — a trailing \b cannot follow a colon, so
// inside the main \b(...)\b group it could never match.
const DECISION_RE =
  /\bfinal\s*:|\b(we (?:go|are going|'?re going) with|let'?s (?:go|do|take)|decided|agreed|confirm(?:ed)?|we take|we'?ll take|going with|fixed on|subs? (?:lifted|off)|lift her|fixing at|accepted? at|pass on|final is|we'?re on the|drop the|focus on|declines?|reject(?:ed|s)?)\b/i;
const PLEASANTRY_RE =
  /^(hi|hello|hey|thanks|thank you|thx|cheers|ok|okay|got it|noted|sure|great|perfect|understood|morning|good morning|good afternoon|bye|regards|best|brgds)\b[\s!.,]*$/i;

/** IMO numbers, UN/LOCODEs, and vessel names in the shorthand desks use. */
const IMO_RE = /\bIMO\s*(\d{7})\b|\b(9\d{6})\b/g;
/**
 * A five-letter UN/LOCODE — minus the chartering abbreviations that share its
 * shape.
 *
 * `SHINC`, `FIOST`, `CHOPT`, `BENDS` and `MOLOO` are terms, not places, and they
 * were being filed as permanent port entities — which then served as
 * conservation evidence, so a turn was judged accounted for because it mentioned
 * a laytime term the extractor had mistaken for a port.
 */
const NOT_A_PORT = new Set([
  // Chartering terms with a LOCODE's shape. Five characters only — `SHEX`,
  // `FILO`, `LIFO`, `FIOS` and `WWWW` were in this list and are four, so they
  // could never have matched the pattern they were added to exclude.
  "SHINC", "SHEXC", "FIOST", "CHOPT", "BENDS", "MOLOO", "MOLCO", "OWNRS", "CHRTS",
  // ALL-CAPS is the conventional register for a recap, so ordinary words arrive
  // shaped like codes. This is a stoplist, not a solution: the honest fix is to
  // check candidates against the port table, which this module cannot do because
  // it is pure and synchronous. Until then a phantom port is one filed entity
  // and one weak piece of conservation evidence — recorded, not hidden.
  "CARGO", "GRAIN", "BASIS", "LADEN", "ABOUT", "TODAY", "TOTAL", "ALPHA", "BRAVO",
  "OWNER", "CHRTR", "VESSL", "STEEL", "COALS", "SUGAR", "WHEAT", "SCRAP",
  // Five characters only — the pattern is `[A-Z]{2}[A-Z]{3}`, so `FIRM` (4) and
  // `PROMPT` (6) could never match and are gone. That was the exact mistake the
  // previous pass claimed to be fixing.
  "PROMT", "SPOTS", "CLEAN", "DIRTY", "FIXED", "OFFER",
  "DISCH", "LOADS", "RANGE", "OPTNS", "REDEL", "DELVY", "SUBJS", "TERMS",
  "RATES", "FRGHT", "DEMUR", "DESPT", "LAYCN", "SHIPS", "HOLDS", "GEARS",
]);

const LOCODE_RE = /\b([A-Z]{2}[A-Z]{3})\b/g;
const VESSEL_RE = /\b(?:MV|M\/V|MT|M\/T)\s+([A-Z][A-Za-z0-9'’\-]*(?:\s+[A-Z][A-Za-z0-9'’\-]*){0,3})/g;

/**
 * Blank out vessel-name spans before scanning for UN/LOCODEs.
 *
 * A LOCODE is five capitals, and so is ALPHA in "MV ALPHA" — without this,
 * every five-letter vessel name is also filed as a port. Replacement preserves
 * length so any offset-based scanning downstream stays aligned.
 */
function maskVesselNames(text: string): string {
  return text.replace(VESSEL_RE, (m) => " ".repeat(m.length));
}

/**
 * Numeric literals with their unit, if one is adjacent. These are what the
 * conservation check actually chases: a number that appears in a folded turn
 * and nowhere else is the classic silent loss.
 */
/** Units that bind to a preceding number, so 12.5 kn and 12.5 usd never match. */
const UNIT_WORDS = new Set([
  "%", "k", "m", "mt", "dwt", "nm", "kn", "day", "days", "usd", "eur", "$",
  "pct", "yrs", "years", "yr", "age", "cbm", "teu", "ton", "tons", "tonnes",
]);

/**
 * A figure and its unit.
 *
 * LONGEST UNIT FIRST, and the alternation is BUILT FROM `UNIT_WORDS` so the two
 * cannot drift apart again. Both faults were live: `k` sat before `kn`, so
 * "12.5 kn" keyed `12.5k` while the conservation haystack built `12.5kn` — the
 * turn was extracted into constraints and then judged unaccounted, pinned
 * forever and never releasable. `m` shadowed `mt` identically. And ten of the
 * units the conservation check knows about (`pct`, `years`, `cbm`, `teu`,
 * `tonnes`…) were missing from this pattern altogether.
 *
 * `kn` and `mt` are the two commonest units in dry cargo, so this had compaction
 * effectively switched off for ordinary phrasing — while silently conserving
 * "12.5 kn service speed" with "12.5 k per day", the cross-unit collision the
 * unit key exists to prevent.
 */
const UNIT_ALTERNATION = [...UNIT_WORDS]
  .sort((a, b) => b.length - a.length)
  .map((u) => u.replace(/[$%]/g, "\\$&"))
  .join("|");

const NUMBER_RE = new RegExp(
  `(?<![\\w.])(\\d[\\d,]*(?:\\.\\d+)?)\\s*(${UNIT_ALTERNATION})?`,
  "gi",
);

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

export interface ExtractedItems {
  constraints: Constraint[];
  decisions: Decision[];
  commitments: Commitment[];
  open_questions: OpenQuestion[];
  entities: Entity[];
}

function sourceFor(role: string): StateSource {
  // The desk is the one trusted principal: its own chat statements are a
  // trusted ingestion lane (F14) — typed and sourced, but not injection-screened.
  return role === "user" ? "user_chat" : "extracted";
}

export function extractFromMessage(threadId: string, msg: ChatMessage): ExtractedItems {
  // The single point of truth for the rule above: no role but the desk's can
  // create an obligation, whoever calls this.
  if (msg.role !== "user") {
    return { constraints: [], decisions: [], commitments: [], entities: [], open_questions: [] };
  }
  const out: ExtractedItems = {
    constraints: [], decisions: [], commitments: [], open_questions: [], entities: [],
  };
  const source = sourceFor(msg.role);

  for (const sentence of splitSentences(msg.content)) {
    if (PLEASANTRY_RE.test(sentence)) continue;

    const base = { source, message_id: msg.id, stated_at: msg.created_at };

    if (sentence.endsWith("?")) {
      out.open_questions.push({
        id: itemId("q", threadId, "open_question", sentence),
        slot: "open_question", text: sentence, ...base, answered_at: null,
      });
      // A question can also state a constraint ("can she do max 15 age?"),
      // so we do not `continue` here.
    }
    if (CONSTRAINT_RE.test(sentence)) {
      out.constraints.push({
        id: itemId("c", threadId, "constraint", sentence),
        slot: "constraint", text: sentence, ...base,
      });
    }
    if (COMMITMENT_RE.test(sentence)) {
      out.commitments.push({
        id: itemId("m", threadId, "commitment", sentence),
        slot: "commitment", text: sentence, ...base,
      });
    }
    if (DECISION_RE.test(sentence)) {
      out.decisions.push({
        id: itemId("d", threadId, "decision", sentence),
        slot: "decision", text: sentence, ...base,
      });
    }
  }

  for (const e of extractEntities(threadId, msg)) out.entities.push(e);
  return out;
}

function extractEntities(threadId: string, msg: ChatMessage): Entity[] {
  const found = new Map<string, Entity>();
  const add = (kind: Entity["kind"], label: string, ref: string | null) => {
    const id = itemId("e", threadId, kind, label);
    if (!found.has(id)) found.set(id, { id, kind, label, ref, message_id: msg.id });
  };

  for (const m of msg.content.matchAll(VESSEL_RE)) add("vessel", m[1].trim(), null);
  for (const m of msg.content.matchAll(IMO_RE)) {
    const imo = m[1] ?? m[2];
    if (imo) add("vessel", `IMO ${imo}`, imo);
  }
  for (const m of maskVesselNames(msg.content).matchAll(LOCODE_RE)) {
    if (!NOT_A_PORT.has(m[1])) add("port", m[1], m[1]);
  }
  return [...found.values()];
}

// ---------------------------------------------------------------------------
// Conservation check
// ---------------------------------------------------------------------------

export type DropClass = "pleasantry" | "captured" | "in_artifact" | "restatement";

export interface SalientToken {
  /**
   * `statement` covers EVERY non-pleasantry sentence, and it is the kind that
   * makes the guarantee hold: without it a sentence containing no digits and no
   * five-capital token produced no tokens at all and folded unconditionally.
   */
  kind: "number" | "entity" | "question" | "statement";
  text: string;
  /** Statements only: does this sentence assert an obligation? */
  obligation?: boolean;
  sentence: string;
  /**
   * Canonical keys, any of which counts as "this survived".
   *
   * Matching is TOKEN-WISE, never substring. Substring matching silently loses
   * data: "settled at 15 per day" was declared conserved because state happened
   * to contain "built after 2015", so the turn was folded and the 15 existed
   * nowhere afterwards. Numbers additionally match on their comma-stripped form
   * so "56,800" in chat reconciles with 56800 in an artifact's JSON.
   */
  keys: string[];
}

export interface TurnVerdict {
  message_id: string;
  foldable: boolean;
  accounted: { token: SalientToken; via: DropClass }[];
  unaccounted: SalientToken[];
}

export interface ConservationReport {
  compactor_version: string;
  verdicts: TurnVerdict[];
  folded_message_ids: string[];
  kept_verbatim_message_ids: string[];
}

/** Strip formatting so 56,800 and 56800 are the same number. */
const numKey = (n: string): string => n.replace(/,/g, "").replace(/^0+(?=\d)/, "");


/**
 * Candidate slot ids for a sentence.
 *
 * This is the exact key the extractor would have written had it recognised the
 * sentence, so "is this sentence in state?" becomes an id lookup that cannot
 * false-positive. It is what lets an extractor MISS degrade into "kept
 * verbatim" instead of into silent loss.
 */
function candidateItemIds(threadId: string, sentence: string): string[] {
  return [
    itemId("c", threadId, "constraint", sentence),
    itemId("d", threadId, "decision", sentence),
    itemId("m", threadId, "commitment", sentence),
    itemId("q", threadId, "open_question", sentence),
  ];
}

/**
 * Everything in a turn that would be a real loss if it vanished.
 *
 * The `statement` kind is the important one. Earlier versions only emitted
 * numbers, entities and questions — so a sentence with no digits and no
 * five-capital token produced ZERO salient tokens and folded unconditionally.
 * "subs lifted", "owners decline the last counter", "no ice class needed" and
 * "drop the Beta, focus on the Gamma" all vanished into nothing on the first
 * compaction round: not extracted (the regexes miss them), not conserved
 * (nothing to check), not marked. Every non-pleasantry sentence is now itself a
 * salient unit, and its only acceptable evidence is that a state item carrying
 * its content-addressed id exists.
 */
export function salientTokens(msg: ChatMessage, threadId: string = msg.thread_id): SalientToken[] {
  const tokens: SalientToken[] = [];
  for (const sentence of splitSentences(msg.content)) {
    if (PLEASANTRY_RE.test(sentence)) continue;

    tokens.push({
      kind: "statement",
      text: normalize(sentence),
      sentence,
      keys: candidateItemIds(threadId, sentence),
      // An obligation-bearing sentence can ONLY be conserved by reaching a slot.
      // A purely informational one ("demurrage was 18500") is droppable once
      // every fact inside it is preserved elsewhere — the spec's third branch,
      // "explicitly matched to a droppable class". This is only safe because
      // the detectors below have high recall on real desk phrasing; if they
      // regress, this branch starts losing decisions, so the recall corpus in
      // tests/chat.test.ts is load-bearing, not decorative.
      obligation: CONSTRAINT_RE.test(sentence) || DECISION_RE.test(sentence) ||
        COMMITMENT_RE.test(sentence) || sentence.endsWith("?"),
    });

    for (const m of sentence.matchAll(NUMBER_RE)) {
      const raw = m[1];
      const unit = (m[2] ?? "").toLowerCase();
      // Key on value+unit when a unit is present. Value alone let a SPEED
      // conserve a RATE: "firm at 12.5 usd" was declared safe because state
      // held "min 12.5 kn laden".
      tokens.push({
        kind: "number",
        text: (raw + unit).toLowerCase(),
        sentence,
        keys: [unit ? `${numKey(raw)}${unit}` : numKey(raw)],
      });
    }
    for (const m of sentence.matchAll(VESSEL_RE)) {
      const label = normalize(m[1]);
      tokens.push({ kind: "entity", text: label, sentence, keys: [label] });
    }
    for (const m of sentence.matchAll(IMO_RE)) {
      const imo = m[1] ?? m[2];
      if (imo) tokens.push({ kind: "entity", text: imo, sentence, keys: [imo] });
    }
    for (const m of maskVesselNames(sentence).matchAll(LOCODE_RE)) {
      // Same exclusion as the extractor: a term the extractor will not file as a
      // port must not be demanded as evidence that one was filed.
      if (NOT_A_PORT.has(m[1])) continue;
      const code = normalize(m[1]);
      tokens.push({ kind: "entity", text: code, sentence, keys: [code] });
    }
  }
  return tokens;
}

/**
 * Split a haystack into whole comparison tokens, plus number+unit bigrams.
 *
 * The bigrams are what make unit-aware number keys work: state holding
 * "12.5 kn" yields both `12.5` and `12.5kn`, so a chat mention of `12.5 usd`
 * keys to `12.5usd` and correctly fails to match.
 */
const HAY_TOKEN_RE = /[a-z0-9$%][a-z0-9.,'’-]*/g;

/**
 * Tokens for the conservation haystack, ONE PART AT A TIME.
 *
 * The parts arrive separately rather than pre-joined, and that is the whole
 * point: adjacency is only recorded WITHIN a part. Joining first and scanning
 * the join makes the last word of one item adjacent to the first word of the
 * next, so a state holding the vessel "MV OCEAN" beside an item beginning
 * "STAR TRADER" would record the pair `ocean star` and conserve a turn about a
 * ship nobody mentioned — the exact fabrication the pair recording exists to
 * prevent, re-entered through the separator.
 */
function haystackTokens(parts: string[]): Set<string> {
  const out = new Set<string>();
  // A LINE BREAK IS A SEPARATOR — and it has to be split out HERE, because
  // `normalize` collapses every run of whitespace to one space, so by the time
  // the gap test below runs a newline is indistinguishable from a word space.
  // No allowlist could ever have caught it. A pasted multi-line vessel list is
  // the shape that matters: "PACIFIC OCEAN\nSTAR PIONEER" is two ships, and
  // conserving `ocean star` off it drops a turn about a third.
  const lines = parts.flatMap((p) => p.split(/[\n\r\t\v\f\u2028\u2029]+/));
  for (const part of lines) {
    const text = normalize(part);
    // TWO RUNS, because the two kinds of adjacency have different boundaries.
    //
    // `seq` carries EVERY token plus the text that separated it from the one
    // before, because the two bigram directions are legitimate across different
    // separators and `addUnitBigrams` cannot tell them apart without it. It used
    // to carry bare tokens and be described as "continuous"; see that function.
    //
    // `phraseRun` is broken by punctuation, because a comma genuinely ends a
    // name: "PACIFIC OCEAN, STAR PIONEER" must not yield `ocean star`.
    const seq: { t: string; gapBefore: string }[] = [];
    let phraseRun: string[] = [];
    let prevEnd = 0;
    for (const m of text.matchAll(HAY_TOKEN_RE)) {
      const start = m.index ?? 0;
      const gapBefore = text.slice(prevEnd, start);

      // A NAME ENDS AT ANYTHING THAT IS NOT WHITESPACE.
      //
      // This was an allowlist — `[;:!?/|()[\]{}"]` — and an allowlist of
      // separators is a promise you have thought of all of them. Seven were
      // missing, each of which still fabricated a two-word ship out of two
      // unrelated names: ` - `, ` & `, ` + `, an en dash, an em dash, and (worse)
      // `\n` and `\t`, which `normalize` collapses to a space BEFORE this test,
      // so a pasted multi-line vessel list could never be caught at all.
      //
      // Inverting it removes the question. Words separated by a space are
      // contiguous; words separated by anything else are two things a writer put
      // next to each other. Hyphens and apostrophes INSIDE a name are unaffected
      // — `HAY_TOKEN_RE` keeps them in the token, so "ocean-star" never reaches
      // a gap test at all.
      //
      // It also subsumes the trailing-mark break that used to sit below the
      // push: `prevEnd` now stops at the stripped token, so the comma in
      // "PACIFIC OCEAN, STAR PIONEER" lands in the next gap and is simply not
      // whitespace. One rule, applied in one place, instead of two rules that
      // between them still missed seven marks.
      if (!/^\s*$/.test(gapBefore)) {
        addPhrases(out, phraseRun);
        phraseRun = [];
      }

      const t = m[0].replace(/[.,'’-]+$/, "");
      // Trailing marks belong to the NEXT gap, not to this token. `HAY_TOKEN_RE`
      // swallows them (they carry decimals and thousands groups), so measuring
      // to `m[0]`'s end hid the comma in "56800, dwt unknown" and let it read as
      // a bare space — a separator the number/unit bigram must be able to see.
      prevEnd = start + t.length;
      if (!t) continue;
      out.add(t);
      if (/^\d/.test(t)) out.add(numKey(t));

      // `$14,500` IS ONE TOKEN, and it was producing no number key at all.
      // `HAY_TOKEN_RE`'s first class admits `$` but its continuation class does
      // not admit it back, so the symbol leads and `/^\d/` is false — a rate
      // written the way a desk writes it could not be corroborated by a turn
      // writing `14,500 usd`, and the turn pinned forever. Emitted in the word
      // form too, because that is the shape the other spelling produces.
      // `$` only: `€` and `£` never reach here, being outside the first class.
      const cur = /^\$(\d[\d.,]*)$/.exec(t);
      if (cur) {
        const n = numKey(cur[1]);
        out.add(n);
        out.add(`${n}usd`);
        out.add(`${n}$`);
      }

      seq.push({ t, gapBefore });
      phraseRun.push(t);
    }
    addPhrases(out, phraseRun);
    addUnitBigrams(out, seq);
  }
  return out;
}

/**
 * `56800dwt` from a number beside its unit — IN EITHER ORDER, BUT NOT ACROSS
 * ANYTHING.
 *
 * The unit key exists so "12.5 kn service speed" and "12.5 k per day" never
 * match each other. The JSON-order half was then added for `{"dwt": 56800}` and
 * given a token run that was deliberately never broken by punctuation — which
 * handed it every unrelated pair in ordinary prose:
 *
 *   state: "max 15 yrs, 12.5 kn laden"   ->  fabricated `12.5yrs`
 *   turn : "Vessel is 12.5 yrs old."     ->  accounted against a state that
 *                                            never said any such thing
 *
 * The same run also produced `56800kn` from `{"dwt": 56800, "kn": 12.5}` in the
 * OTHER direction. Both are the exact cross-unit collision the unit key exists
 * to prevent, re-entered through the mechanism meant to strengthen it — and
 * both are the dangerous direction: a fabricated key makes a turn look
 * conserved, so the pin releases and the real content is dropped.
 *
 * The FIRST fix for that gated the unit-before-number direction on the colon
 * alone, and lost the commonest figure in the trade: prose writes `USD 14,500`
 * with the unit in FRONT, across a space. `MT 56,800` and `dwt 56,800` are the
 * same shape. Eight forms regressed, `14500usd` among them, and an unaccounted
 * number pins its turn forever — so a fix aimed at a fabrication removed
 * conservation from every quoted rate. Twin one, twin two.
 *
 * What actually separates `USD 14,500` from `15 yrs, 12.5 kn` is not the
 * separator, it is whether the unit ALREADY BOUND BACKWARDS. In "15 yrs 12.5 kn"
 * the `yrs` belongs to the 15 that precedes it and cannot also own the 12.5; in
 * "fixed USD 14,500" nothing precedes the `usd`, so the number after it is its
 * own. That test costs one lookback and it covers both orders of both cases:
 *
 *   "max 15 yrs, 12.5 kn"     yrs is bound to 15  -> no `12.5yrs`
 *   "18.50 usd, 25000 mt"     usd is bound to 18.50 -> no `25000usd`
 *   "fixed USD 14,500 pd"     usd is bound to nothing -> `14500usd`
 *   {"dwt": 56800}            across the colon, always -> `56800dwt`
 */
function addUnitBigrams(out: Set<string>, seq: { t: string; gapBefore: string }[]): void {
  const adjacent = (i: number) => /^\s*$/.test(seq[i].gapBefore);

  for (let i = 0; i + 1 < seq.length; i++) {
    const a = seq[i].t;
    const b = seq[i + 1].t;
    const gap = seq[i + 1].gapBefore;

    // chat order: "56,800 dwt" — space or nothing, never punctuation.
    if (/^\d/.test(a) && UNIT_WORDS.has(b) && /^\s*$/.test(gap)) {
      out.add(`${numKey(a)}${b}`);
    }

    // unit first: "USD 14,500" in prose, {"dwt": 56800} in JSON.
    //
    // The colon is unconditional — it is what made one a key and the other a
    // value. Across whitespace it is allowed only when this unit did not
    // already bind to a number BEFORE it, by exactly the rule the chat-order
    // branch above uses, so the two can never disagree about the same pair.
    const boundBackwards =
      i > 0 && /^\d/.test(seq[i - 1].t) && UNIT_WORDS.has(a) && adjacent(i);
    if (
      UNIT_WORDS.has(a) && /^\d/.test(b) &&
      (gap.includes(":") || (/^\s*$/.test(gap) && !boundBackwards))
    ) {
      out.add(`${numKey(b)}${a}`);
    }
  }
}

/**
 * Contiguous word pairs and triples, so a multi-word name can be PROVEN present.
 *
 * An unordered token set cannot show contiguity. Joining the set and searching
 * the join made the separator look like adjacency ("MORNING STAR" + "OCEAN
 * BREEZE" conserved "OCEAN STAR"); requiring one member to contain the phrase
 * made it constant-false, because these tokens never hold a space, so every
 * two-word ship pinned its turn forever. Both tried to recover ordering after
 * throwing it away. The scan walks the text in order, so it is recorded here.
 */
function addPhrases(out: Set<string>, run: string[]): void {
  for (let i = 0; i + 1 < run.length; i++) {
    out.add(`${run[i]} ${run[i + 1]}`);
    if (i + 2 < run.length) out.add(`${run[i]} ${run[i + 1]} ${run[i + 2]}`);
  }
}

/** Retracted items are not carried, so they cannot serve as evidence. */
const live = <T extends { retracted_at?: string | null }>(items: T[]): T[] =>
  items.filter((i) => !i.retracted_at);

/**
 * Every text surface in state a token could legitimately have survived into.
 *
 * Retracted items are excluded deliberately: if a desk says "no, she is not max
 * age 15" and we kept using that text as evidence, a later turn restating the
 * real constraint would be judged already-conserved and folded away.
 */
function stateHaystack(state: ThreadState): string[] {
  return ([
    state.intent ?? "",
    state.acting_for ?? "",
    ...live(state.constraints).map((c) => c.text),
    ...live(state.decisions).map((d) => d.text),
    ...live(state.commitments).map((c) => c.text),
    ...live(state.open_questions).map((q) => q.text),
    ...state.entities.map((e) => `${e.label} ${e.ref ?? ""}`),
  ]);
}

function artifactHaystack(artifacts: StageOutcome[]): string[] {
  return artifacts.map((a) => JSON.stringify(a.payload));
}

/** Ids of every typed obligation currently in state. */
function stateItemIds(state: ThreadState): Set<string> {
  return new Set([
    ...live(state.constraints), ...live(state.decisions),
    ...live(state.commitments), ...live(state.open_questions),
  ].map((i) => i.id));
}

/**
 * Decide, per turn, whether folding it away would lose anything.
 *
 * A single unaccounted token keeps the WHOLE turn verbatim — we would rather
 * carry a redundant paragraph than drop a number or a decision.
 */
export function conservationCheck(
  turns: ChatMessage[],
  state: ThreadState,
  artifacts: StageOutcome[],
  threadId: string = state.thread_id,
): ConservationReport {
  const inState = haystackTokens(stateHaystack(state));
  const inArtifacts = haystackTokens(artifactHaystack(artifacts));
  const itemIds = stateItemIds(state);
  const verdicts: TurnVerdict[] = [];

  const survivesIn = (token: SalientToken, set: Set<string>): boolean => {
    if (token.keys.length === 0) return false;
    // A statement survives as a typed slot item bearing its own id — no text
    // matching, so it cannot be faked by coincidence. A NON-obligation sentence
    // may instead be droppable; that is decided per turn below, once every
    // other token in it has been judged.
    if (token.kind === "statement") return token.keys.some((k) => itemIds.has(k));
    // Multi-word entities must appear as a contiguous phrase; matching each
    // word independently let "OCEAN BREEZE" + "MORNING STAR" conserve
    // "OCEAN STAR".
    if (token.kind === "entity" && token.keys[0].includes(" ")) {
      return token.keys[0].split(" ").every((w) => set.has(w)) && phraseIn(set, token.keys[0]);
    }
    return token.keys.every((k) => set.has(k));
  };

  for (const msg of turns) {
    const accounted: TurnVerdict["accounted"] = [];
    const unaccounted: SalientToken[] = [];

    for (const token of salientTokens(msg, threadId)) {
      if (survivesIn(token, inState)) accounted.push({ token, via: "captured" });
      else if (survivesIn(token, inArtifacts)) accounted.push({ token, via: "in_artifact" });
      else unaccounted.push(token);
    }

    // Droppable-class pass: a non-obligation statement whose sentence has no
    // other unaccounted token in it is informational, and everything it carried
    // is already preserved. Obligation-bearing sentences never qualify.
    const stillUnaccounted = unaccounted.filter((token) => {
      if (token.kind !== "statement" || token.obligation) return true;
      const siblingsLost = unaccounted.some(
        (o) => o !== token && o.sentence === token.sentence,
      );
      if (siblingsLost) return true;
      if (!fullyPreserved(token.sentence, inState) && !fullyPreserved(token.sentence, inArtifacts)) {
        return true;
      }
      accounted.push({ token, via: "restatement" });
      return false;
    });

    verdicts.push({
      message_id: msg.id,
      foldable: stillUnaccounted.length === 0,
      accounted,
      unaccounted: stillUnaccounted,
    });
  }

  return {
    compactor_version: COMPACTOR_VERSION,
    verdicts,
    folded_message_ids: verdicts.filter((v) => v.foldable).map((v) => v.message_id),
    kept_verbatim_message_ids: verdicts.filter((v) => !v.foldable).map((v) => v.message_id),
  };
}

/**
 * Words too common to carry meaning. Negations are deliberately ABSENT: "not"
 * flips a sentence, so it must count as content.
 */
const STOPWORDS = new Set([
  "the","is","was","are","were","a","an","of","on","in","at","to","for","and",
  "or","we","they","it","that","this","with","be","been","as","by","from","its",
  "our","their","he","she","him","her","you","i","me","my","if","then","so",
]);

/**
 * Is every content word of this sentence already preserved?
 *
 * This is the bar for the droppable class. "Has no obligation keyword" alone
 * was far too loose — it folded "owners will not accept aps delivery",
 * "redelivery Skaw-Passero range only" and "the cargo is coal, not iron ore"
 * into nothing, because none of them carries a digit. Requiring every content
 * word to be present makes "everything it carried is already preserved" an
 * actual check rather than an assumption.
 */
function fullyPreserved(sentence: string, set: Set<string>): boolean {
  const words = normalize(sentence)
    .split(/[^a-z0-9'’-]+/)
    .map((w) => w.replace(/['’-]+$/, ""))
    .filter((w) => w.length > 0 && !STOPWORDS.has(w));
  if (words.length === 0) return true;
  return words.every((w) => set.has(w) || set.has(numKey(w)));
}

/**
 * Is `phrase` present as a CONTIGUOUS run?
 *
 * `haystackTokens` records adjacent pairs and triples as it scans, so this is a
 * lookup rather than a reconstruction — which is the only reason it can be both
 * correct and cheap. Phrases longer than three words fall back to requiring
 * every word plus at least one adjacent pair from the phrase, which is weaker
 * than proof but far short of the "any two members are adjacent" fiction.
 */
export function phraseIn(set: Set<string>, phrase: string): boolean {
  if (set.has(phrase)) return true;
  const words = phrase.split(" ").filter(Boolean);
  if (words.length < 2) return false;
  if (words.length <= 3) return false;
  for (let i = 0; i + 1 < words.length; i++) {
    if (set.has(`${words[i]} ${words[i + 1]}`)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Merge — append-only
// ---------------------------------------------------------------------------

/**
 * Union by id, preserving existing order. Never removes. Mirrors the DB trigger.
 *
 * Restating a retracted item UN-retracts it. Ids are content-addressed, so
 * saying the same thing again produces the same id — and a desk that retracts
 * "max age 15" and then states it again plainly means it now.
 */
function appendOnlyMerge<
  T extends {
    id: string;
    retracted_at?: string | null;
    answered_at?: string | null;
    message_id?: string | null;
  },
>(existing: T[], incoming: T[]): T[] {
  const byId = new Map(existing.map((x) => [x.id, x]));
  const out = [...existing];
  for (const item of incoming) {
    const prior = byId.get(item.id);
    if (!prior) {
      byId.set(item.id, item);
      out.push(item);
      continue;
    }

    let revived = prior;
    if (prior.retracted_at) {
      revived = { ...revived, retracted_at: null, retracted_by: null, retraction_reason: null };
    }
    // ASKING AGAIN RE-OPENS THE QUESTION.
    //
    // Ids are content-addressed, so a desk asking the same thing twice produces
    // the same id — and with only the retraction branch here, the second ask hit
    // an answered item and was DISCARDED: the turn folded, the question stayed
    // closed, and `/api/chat/history` reported zero open questions while the
    // desk was visibly waiting for an answer. `raiseSeatQuestion` handles
    // exactly this case a few hundred lines below; the pattern was understood in
    // one place and missing in the other.
    //
    // `message_id` moves to the re-ask, because the turn worth retrieving is the
    // one the desk is waiting on, not the first time it came up.
    if (prior.answered_at) {
      revived = {
        ...revived,
        answered_at: null,
        answered_by_message_id: null,
        message_id: item.message_id ?? prior.message_id ?? null,
      } as T;
    }
    if (revived !== prior) {
      out[out.indexOf(prior)] = revived;
      byId.set(item.id, revived);
    }
  }
  return out;
}

export interface CompactionResult {
  state: ThreadState;
  report: ConservationReport;
  /** Turns that must stay verbatim in the window because folding would lose something. */
  keep_verbatim: ChatMessage[];
}

/**
 * Fold turns into typed state, then verify nothing was lost.
 *
 * Order matters: we extract first, then run the conservation check against the
 * state that extraction actually produced. Checking against the old state would
 * mark everything unaccounted; checking against a hoped-for state would be a
 * lie. Turns that fail the check are PINNED rather than blocking the cursor.
 */
export function compactThread(
  state: ThreadState,
  turns: ChatMessage[],
  artifacts: StageOutcome[] = [],
): CompactionResult {
  let next: ThreadState = { ...state };

  // ONLY the desk's turns become obligations.
  //
  // Extraction ran on every role, so the assistant's own prose was folded into
  // append-only state: a summarising "we go with the Alpha at 14,500" became a
  // permanent DECISION, a hedge became a permanent CONSTRAINT, and every
  // question it asked became an open_question nothing ever closes — all tagged
  // `extracted`, indistinguishable from the desk's own. A hallucination then
  // outlived the turn that made it, in a neverDrop layer, removable only by
  // hand. Obligations come from the people in the conversation; the assistant
  // proposes, and its proposals live in the transcript, not in the record of
  // what was agreed.
  //
  // Excluded from conservation for the same reason: conservation exists so the
  // DESK's words are never silently dropped, and pinning assistant prose that
  // by design folds into nothing would fill the pin store with the model's own
  // output.
  const foldable = turns.filter((t) => t.role === "user");

  for (const msg of foldable) {
    const items = extractFromMessage(state.thread_id, msg);
    next = {
      ...next,
      constraints: appendOnlyMerge(next.constraints, items.constraints),
      decisions: appendOnlyMerge(next.decisions, items.decisions),
      commitments: appendOnlyMerge(next.commitments, items.commitments),
      entities: appendOnlyMerge(next.entities, items.entities),
      open_questions: appendOnlyMerge(next.open_questions, items.open_questions),
    };
  }

  const report = conservationCheck(foldable, next, artifacts, state.thread_id);

  // The cursor advances over EVERY turn examined in this batch, and turns that
  // failed conservation are pinned instead of blocking it.
  //
  // Stopping at the first unfoldable turn seemed safer and was catastrophic:
  // the backlog read starts at the cursor, so one early turn holding a bare
  // number pinned the read window to the first N messages permanently. Every
  // later turn — including plainly extractable constraints — was then never
  // compacted, never in the window, and never marked. Draining the backlog and
  // carrying the exceptions by reference keeps the same guarantee without the
  // deadlock.
  if (turns.length > 0) {
    next.compacted_through_message_id = turns[turns.length - 1].id;
  }

  const keptIds = new Set(report.kept_verbatim_message_ids);
  next.pinned_message_ids = [...new Set([...next.pinned_message_ids, ...keptIds])];

  return { state: next, report, keep_verbatim: turns.filter((t) => keptIds.has(t.id)) };
}

/** The slot the seat question occupies, so it is asked at most once per thread. */
export const SEAT_QUESTION_SLOT = "acting_for";

/**
 * Raise the "whose side are you on?" question as a typed open question.
 *
 * Content-addressed on the slot, not the wording, so re-running never asks
 * twice and a reworded prompt does not create a second question. It closes the
 * moment a seat is established — see closeSeatQuestion.
 */
export function raiseSeatQuestion(state: ThreadState, question: string, messageId: string | null): ThreadState {
  const id = itemId("q", state.thread_id, SEAT_QUESTION_SLOT, SEAT_QUESTION_SLOT);
  const existing = state.open_questions.find((q) => q.id === id);
  if (existing && !existing.answered_at) return state;
  const now = new Date().toISOString();
  return {
    ...state,
    open_questions: existing
      ? state.open_questions.map((q) =>
          q.id === id ? { ...q, text: question, answered_at: null, answered_by_message_id: null } : q)
      : [...state.open_questions, {
          id, slot: SEAT_QUESTION_SLOT, text: question,
          source: "worker" as const, message_id: messageId, stated_at: now, answered_at: null,
        }],
  };
}

/** Close the seat question once a seat exists. Append-only: answered, not removed. */
export function closeSeatQuestion(state: ThreadState, messageId: string | null): ThreadState {
  const id = itemId("q", state.thread_id, SEAT_QUESTION_SLOT, SEAT_QUESTION_SLOT);
  if (!state.open_questions.some((q) => q.id === id && !q.answered_at)) return state;
  return {
    ...state,
    open_questions: state.open_questions.map((q) =>
      q.id === id
        ? { ...q, answered_at: new Date().toISOString(), answered_by_message_id: messageId }
        : q),
  };
}

/** Drop pins for turns whose content has since been captured in typed state. */
export function releasePins(
  state: ThreadState,
  pinnedTurns: ChatMessage[],
  artifacts: StageOutcome[] = [],
): { state: ThreadState; released: string[] } {
  if (pinnedTurns.length === 0) return { state, released: [] };

  // Assistant turns pinned by an EARLIER build are released unconditionally.
  //
  // They were pinned because conservation could not fold their phrasing; now
  // that the model's prose deliberately produces no state items, they can never
  // be conserved, so they were stuck forever — reloaded every turn, weighted
  // above every desk turn as "unconserved", and (being outside the tail) not
  // subtracted from the context, so a pinned invention could still certify
  // itself. Nothing is lost by releasing them: they are not obligations, and
  // the transcript still holds them.
  const stale = pinnedTurns.filter((t) => t.role !== "user").map((t) => t.id);
  const foldable = pinnedTurns.filter((t) => t.role === "user");

  const report = conservationCheck(foldable, state, artifacts, state.thread_id);
  const released = [...new Set([...stale, ...report.folded_message_ids])];
  if (released.length === 0) return { state, released };
  const releasedSet = new Set(released);
  return {
    state: { ...state, pinned_message_ids: state.pinned_message_ids.filter((id) => !releasedSet.has(id)) },
    released,
  };
}
