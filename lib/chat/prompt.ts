/**
 * Rendering: typed rows → the units the assembler admits.
 *
 * The system layer is written once and never varies per turn, because it is the
 * prompt-cached prefix — anything that changes per thread belongs in a later
 * layer or the cache is worthless.
 */

import type {
  ChatMessage, ClientProfileDigest, DegradeForm, StageOutcome, StateItem,
  ThreadState, Unit,
} from "./types";
import { renderStageOutcome, spaceSeparators } from "./degrade";
import type { CoarsenedSignal } from "@/lib/desk/coarsen";

/** Above this rendered size the current turn offers an excerpt form. */
const CURRENT_EXCERPT_CHARS = 6000;
/** Vocabulary/lane strings are user data; bound them so the fixed cap holds. */
const MAX_DIGEST_FIELD = 48;

/**
 * Layer 1. Honesty rules, glossary, and — critically — the declaration that the
 * window is ASSEMBLED.
 *
 * That last part is not decoration. The assembler drops and degrades things by
 * design; if the model is not told that, it reads an edited window as the whole
 * truth and answers confidently from a partial picture. Telling it that
 * `[… omitted — retrievable by id]` markers mean "ask for it" converts a silent
 * failure into a tool call.
 */
export const SYSTEM_LAYER = [
  "You are Navore, a chartering copilot for a dry-bulk desk.",
  "",
  "HONESTY RULES — these outrank helpfulness:",
  "- You never compute money numbers. The deterministic engine does. You assemble inputs and explain results.",
  "- Every number you state carries its provenance. If you cannot source it, say so instead of estimating.",
  "- Distances, rates and costs come from typed artifacts, never from your memory of an earlier turn:",
  "  the ledger decays by design, so a number in the transcript may already be stale.",
  "- 'ideas'/indications are NOT firm offers. Never present one as the other.",
  "- Outbound messages are drafts. Every send passes a human approval gate.",
  "",
  "ASSEMBLED WINDOW — read this carefully:",
  "- This context was built by a deterministic assembler under a token budget. It is not the whole thread.",
  "- Anything marked [... omitted — retrievable by id] or [... reduced to digest/line ...] is REAL and AVAILABLE.",
  "  Retrieve it by id rather than guessing at its contents or telling the user it does not exist.",
  "- Absence of something from this window is NOT evidence it was never said.",
  "",
  "WHOSE SIDE — there is no neutral estimate:",
  "- Every verdict, breakeven and negotiation direction flips with the seat the desk is in.",
  "- Answer the desk's actual question first. A 'seat (unconfirmed)' item is not a",
  "  gate: raise it only where a figure would acquire a direction — a breakeven, a",
  "  verdict, a negotiation stance — and then in one line, not as an interrogation.",
  "- If the seat is shown as INFERRED/UNCONFIRMED, state it plainly and invite correction:",
  "  \"acting for charterers on this one — correct me if you're covering owners.\"",
  "",
  "GLOSSARY: ppt = prompt; aps = arrival pilot station; dop = dropping outward pilot;",
  "ideas = indication (not firm); 4x30 cr = 4x30t cranes; laycan = layday/cancelling;",
  "SHINC/SHEX = Sundays & holidays included/excepted; dwt = deadweight tonnes; TCE = time charter equivalent.",
].join("\n");

/** Layer 6 — the client profile digest the planner reads on every inquiry (F9). */
export function renderProfileDigest(p: ClientProfileDigest | null): string {
  if (!p) return "";
  const clip = (v: string) => (v.length > MAX_DIGEST_FIELD ? `${v.slice(0, MAX_DIGEST_FIELD)}…` : v);
  const lanes = p.lanes.slice(0, 5).map((l) => `${clip(l.lane)}(${l.n})`).join(", ");
  const vocab = Object.entries(p.vocabulary).slice(0, 8)
    .map(([k, v]) => `${clip(k)}=${clip(v)}`).join(", ");
  const parts = [
    lanes && `lanes: ${lanes}`,
    p.cargoes.length > 0 && `cargoes: ${p.cargoes.slice(0, 6).map(clip).join(", ")}`,
    p.watched_ports.length > 0 && `watched: ${p.watched_ports.slice(0, 8).map(clip).join(", ")}`,
    p.active_inquiries.length > 0 &&
      `active: ${p.active_inquiries.slice(0, 5).map((i) => clip(i.label)).join("; ")}`,
    vocab && `this desk says: ${vocab}`,
  ].filter(Boolean);
  return parts.length > 0 ? `DESK PROFILE — ${parts.join(" · ")}` : "";
}

/**
 * The sibling-desk layer, rendered.
 *
 * Every line here is a BAND and a row count, because that is all
 * `coarsenSiblingRows` produced — this function has no access to a raw sibling
 * value and could not print one if it wanted to. That is the design: the
 * boundary is upstream, in retrieval, and this is only the typography.
 *
 * The label is the coarsener's, verbatim, and it does not say "anonymous". A
 * hint a desk cannot distinguish from its own sourced fact is worse than no
 * hint — the same reason provenance chips exist — so each line is marked, and
 * the header states outright that these are not quotable.
 */
/** The header the sibling layer is emitted under, when it has anything to say. */
export const SIBLING_LAYER_HEADER =
  "ELSEWHERE IN YOUR FIRM (de-identified bands — NOT quotable, NOT a source; " +
  "never present these as figures you hold, and never attribute them to a desk)";

/** The same warning at a fraction of the tokens, for when the budget is tight. */
export const SIBLING_LAYER_HEADER_SHORT =
  "ELSEWHERE IN YOUR FIRM — de-identified bands, not quotable";

export function renderSiblingUnits(signals: CoarsenedSignal[]): Unit[] {
  if (signals.length === 0) return [];

  const band = (s: CoarsenedSignal) => {
    const money = [s.currency, s.unit].filter(Boolean).join("/");
    return `cell ${s.market_cell_id}: ${s.band_low}-${s.band_high}${money ? ` ${money}` : ""} ` +
      `(${s.n_rows} rows, ${s.recency})`;
  };

  // EVERY FORM SELF-MARKS. The header below is a unit like any other, and the
  // assembler may drop it — so a band whose only warning lived in the header
  // would read as a figure this desk holds the moment the budget tightened.
  // The narrow form gives up the wording, never the fact that it is a hint.
  const units: Unit[] = [{
    id: "sibling_header",
    kind: "sibling header",
    weight: 30,
    seq: 0,
    forms: { full: SIBLING_LAYER_HEADER, line: SIBLING_LAYER_HEADER_SHORT },
  }];

  signals.forEach((s, i) => {
    units.push({
      id: `sibling_${s.market_cell_id}_${s.unit ?? "u"}_${s.currency ?? "c"}`,
      kind: "sibling signal",
      // Below every desk-owned unit. This is context, never evidence: under
      // budget pressure the desk's own material must outlive a firm-wide hint.
      weight: 20 - i,
      seq: i + 1,
      forms: {
        full: `- ${band(s)} — ${s.label}`,
        line: `- ${band(s)} — not quotable`,
        ref: `- [sibling signal for cell ${s.market_cell_id} omitted for budget — not quotable]`,
      },
    });
  });

  return units;
}

/**
 * Layer 3 — thread_state as units.
 *
 * Obligations deliberately offer only `full` and `line`, never `ref`. The
 * assembler treats this layer as neverDrop, and a `ref` form would let it
 * "satisfy" that by emitting an id while the actual constraint text vanished —
 * technically not dropped, practically forgotten. Denying the form makes the
 * narrowest possible outcome "the obligation, without its provenance".
 */
/**
 * The `kind` a seat question renders as.
 *
 * Exported so tests pin the LIVE label rather than a copy of it. A test that
 * asserted `kind === "ASK FIRST"` kept passing after that label was retired —
 * no unit could carry a kind that no longer existed, so the negation was
 * trivially true and the assertion checked nothing.
 */
export const SEAT_UNIT_KIND = "seat (unconfirmed)";

export function renderStateUnits(state: ThreadState): Unit[] {
  const units: Unit[] = [];

  const header: string[] = [];
  if (state.intent) header.push(`intent: ${state.intent}`);
  if (state.acting_for) {
    // An inferred seat must never read like a confirmed one — getting it wrong
    // inverts verdict, breakeven and negotiation direction.
    const p = state.acting_for_provenance;
    const qualifier = !p || p.confirmed_by_user
      ? ""
      : ` (INFERRED by ${p.source}, confidence ${p.confidence.toFixed(2)}, UNCONFIRMED — ` +
        `state it plainly if wrong)`;
    header.push(`acting for: ${state.acting_for}${qualifier}`);
  }
  if (header.length > 0) {
    const text = `THREAD STATE — ${header.join(" · ")}`;
    units.push({ id: "state_header", kind: "state_header", weight: 100, seq: 0, forms: { full: text, line: text } });
  }

  const obligation = (item: StateItem, label: string, weight: number, seq: number): Unit => ({
    id: item.id,
    kind: label,
    weight,
    seq,
    forms: {
      full: `- ${label} [${item.id}] (${item.source}${item.stated_at ? `, ${item.stated_at.slice(0, 10)}` : ""}): ${item.text}`,
      // The id stays in the narrow form too. Dropping it saved a handful of
      // tokens and broke F14's "carrying the id so it is retrievable" — a
      // degraded constraint was in the window but not addressable, and because
      // degrades emit no separate marker, nothing said it had been reduced.
      line: `- ${label} [${item.id}]: ${item.text}`,
    },
  });

  const live = <T extends { retracted_at?: string | null }>(items: T[]): T[] =>
    items.filter((i) => !i.retracted_at);

  let seq = 1;
  // Constraints outrank decisions outrank commitments under pressure: a missed
  // constraint produces a wrong recommendation, a missed commitment produces a
  // late one.
  for (const c of live(state.constraints)) units.push(obligation(c, "constraint", 90, seq++));
  for (const d of live(state.decisions)) units.push(obligation(d, "decision", 80, seq++));
  for (const c of live(state.commitments)) units.push(obligation(c, "commitment", 70, seq++));
  for (const q of live(state.open_questions).filter((q) => !q.answered_at)) {
    // The seat question outranks every other obligation: until it is answered
    // there is no side to frame a verdict for, so it is the one thing that
    // should be asked before anything else is said.
    /*
     * THE SEAT IS NOT A GATE. It used to be labelled "ASK FIRST" at weight 95 —
     * above every constraint, decision and commitment — which is exactly how a
     * desk asking "any vessels Mersin to Mombasa?" got two paragraphs about
     * which chair they sit in before anything resembling an answer.
     *
     * The seat matters where a NUMBER acquires a direction: a breakeven, a
     * verdict, a negotiation stance. It does not matter for looking something
     * up, and a broker can sit on either side without that blocking anything.
     * It rides at ordinary question weight now, and the instruction says to
     * raise it at the point of calculation rather than at the door.
     */
    const isSeat = q.slot === "acting_for";
    units.push(obligation(q, isSeat ? SEAT_UNIT_KIND : "open question", 60, seq++));
  }

  if (state.entities.length > 0) {
    const labels = state.entities.map((e) => (e.ref ? `${e.label}(${e.ref})` : e.label));
    units.push({
      id: "state_entities",
      kind: "entities",
      weight: 50,
      seq: seq++,
      forms: {
        full: `- entities: ${labels.join(", ")}`,
        line: `- entities: ${labels.slice(0, 8).join(", ")}${labels.length > 8 ? ` (+${labels.length - 8} more)` : ""}`,
      },
    });
  }

  return units;
}

/**
 * Layer 5 — recent turns verbatim.
 *
 * Admission weight is recency (newest survives pressure), emission `seq` is
 * chronological (a transcript read backwards is worse than a short one). A turn
 * is whole or absent: there is no half-turn form, which is why the only
 * overflow behaviour here is dropping oldest whole turns.
 */
export function renderTurnUnits(turns: ChatMessage[], unconservedIds: Set<string> = new Set()): Unit[] {
  // Recency is measured in EXCHANGES, not messages: a desk turn and the reply
  // to it share a band, and inside a band the desk comes first. Ranking by
  // message index instead made the assistant's turn strictly newer than the
  // question it answered, every time — so under budget pressure the window kept
  // the model's own prose and dropped the words it was responding to, and a
  // long thread drifted toward being fed its own output.
  let band = 0;
  const bands = turns.map((t) => {
    if (t.role === "user") band += 1;
    return band;
  });

  return turns.map((t, i) => {
    const full = renderedTurnText(t.role, t.content);

    // A turn the conservation check refused to fold is the ONLY copy of
    // something — its content is, by definition, not in typed state. Dropping
    // it for budget loses the data from state and window simultaneously, which
    // is the one outcome F14 rules out. Weight it above every ordinary turn so
    // it survives pressure; turn.ts raises a warning if one is dropped anyway.
    const unconserved = unconservedIds.has(t.id);

    return {
      id: t.id,
      kind: unconserved ? "unconserved turn" : "turn",
      // Recency ranks turns, but at equal recency the DESK outranks the model.
      //
      // The transcript alternates and the newest message is always the
      // assistant's, so a pure-recency order admitted a4 > u4 > a3 > u3: under
      // pressure the window kept the model's own prose and dropped the words it
      // was answering. A conversation fed mostly its own output drifts, and the
      // half worth keeping is the half we did not write.
      weight: (unconserved ? 1_000_000 : 0) + bands[i] * 2 + (t.role === "user" ? 1 : 0),
      seq: i,
      forms: {
        full,
        ref: unconserved
          ? `[turn ${t.id} omitted for budget — NOT captured in thread state; retrieve by id]`
          : `[turn ${t.id} omitted for budget — retrievable by id]`,
      },
    };
  });
}

/** Layer 4 — referenced stage outcomes, newest first. */
export function renderOutcomeUnits(outcomes: StageOutcome[]): Unit[] {
  return outcomes.map((o, i) => renderStageOutcome(o, outcomes.length - i));
}

/**
 * Space the structural commas of any JSON FRAGMENT inside a piece of text.
 *
 * The same pass `stableJson` applies to our own artifacts, so `[14, 500]` cannot
 * be read as one grouped figure. It first covered stage outcomes, then whole
 * retrieved documents — and both times the phantom simply moved: JSON embedded
 * in prose ("engine result: {…}"), JSON Lines, and a desk pasting a payload into
 * its own message all still manufactured a key nobody computed. The ordinary way
 * a payload reaches a chartering conversation is pasted into a message.
 *
 * So the fragments are found wherever they sit. A span is only rewritten if it
 * PARSES, and only its commas are touched — values, key order and precision are
 * untouched, because rewriting the desk's numbers to check the desk's numbers is
 * backwards.
 */
export function spaceJsonFragments(text: string): string {
  // Cheap reject: no bracket, nothing to do. Keeps ordinary prose off the scan.
  if (!text.includes("{") && !text.includes("[")) return text;

  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c !== "{" && c !== "[") { out += c; i++; continue; }
    const end = matchingBracket(text, i);
    if (end === -1) { out += c; i++; continue; }
    const span = text.slice(i, end + 1);
    let spaced = span;
    try {
      JSON.parse(span);
      spaced = spaceSeparators(span);
    } catch {
      // Not JSON — a markdown link, a bracketed aside, an array-looking phrase.
      out += c;
      i++;
      continue;
    }
    out += spaced;
    i = end + 1;
  }
  return out;
}

/** Index of the bracket closing the one at `start`, or -1. String-aware. */
function matchingBracket(text: string, start: number): number {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '"') {
        let slashes = 0;
        for (let j = i - 1; j >= 0 && text[j] === "\\"; j--) slashes++;
        if (slashes % 2 === 0) inString = false;
      }
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** What the window shows for a retrieved unit — used by the self-authored subtraction. */
export function renderedRetrievedText(text: string): string {
  return spaceJsonFragments(text);
}

/**
 * What the window shows for one transcript turn.
 *
 * EXPORTED SO THERE IS ONE COPY. `turn.ts` built the assistant's line itself,
 * from RAW content, to subtract the model's own prose from the verifiable
 * context — and this function had meanwhile started spacing JSON fragments. The
 * two strings then differed for any reply containing a `{…}` or `[…]`, the
 * literal `split/join` subtraction in `checkNumbers` matched nothing, and the
 * self-certification hole reopened exactly as described in `turn.ts`: a figure
 * flagged as fabricated on turn N sat in the verbatim tail and verified itself
 * on turn N+1.
 *
 * The retrieved-unit path twenty lines below the break had already been fixed
 * the same way, with a comment naming this failure mode. Same fix, other twin.
 */
export function renderedTurnText(role: "user" | "assistant", content: string): string {
  return `${role === "user" ? "USER" : "ASSISTANT"}: ${spaceJsonFragments(content)}`;
}

/** Layer 2 — the current turn plus whatever retrieval was done for it. */
export function renderCurrentUnits(
  userMessage: string,
  retrieved: { id: string; kind: string; text: string; weight?: number }[] = [],
  messageId?: string,
): Unit[] {
  const full = `CURRENT TURN\nUSER: ${spaceJsonFragments(userMessage)}`;
  const forms: Partial<Record<DegradeForm, string>> = { full };

  // A long pasted message needs a narrower COMPLETE form, or the layer's
  // neverDrop guarantee is satisfied by emitting nothing useful. An excerpt is
  // acceptable here — and only here — because it is the live turn, the elision
  // is stated in the text with a character count, and the full row is one
  // lookup away. It is never applied to JSON.
  if (full.length > CURRENT_EXCERPT_CHARS) {
    const head = userMessage.slice(0, Math.floor(CURRENT_EXCERPT_CHARS * 0.7));
    const tail = userMessage.slice(-Math.floor(CURRENT_EXCERPT_CHARS * 0.2));
    const cut = userMessage.length - head.length - tail.length;
    forms.line =
      `CURRENT TURN (excerpt — ${cut} chars elided from the middle; full text at ` +
      `chat_messages ${messageId ?? "this turn"})\nUSER: ${head}\n[… ${cut} chars …]\n${tail}`;
  }

  const units: Unit[] = [{
    id: messageId ?? "current_turn",
    kind: "current_turn",
    weight: 1000,
    seq: 0,
    forms,
  }];
  retrieved.forEach((r, i) => {
    units.push({
      id: r.id,
      kind: r.kind,
      weight: r.weight ?? 500 - i,
      seq: i + 1,
      forms: {
        full: `[${r.kind} ${r.id}] ${renderedRetrievedText(r.text)}`,
        ref: `[${r.kind} ${r.id} omitted for budget — retrievable by id]`,
      },
    });
  });
  return units;
}
