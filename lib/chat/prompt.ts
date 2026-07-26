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
  "- If an 'ASK FIRST' item is present, ask it before giving any directional advice, and say why.",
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
 * Layer 3 — thread_state as units.
 *
 * Obligations deliberately offer only `full` and `line`, never `ref`. The
 * assembler treats this layer as neverDrop, and a `ref` form would let it
 * "satisfy" that by emitting an id while the actual constraint text vanished —
 * technically not dropped, practically forgotten. Denying the form makes the
 * narrowest possible outcome "the obligation, without its provenance".
 */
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
    const isSeat = q.slot === "acting_for";
    units.push(obligation(q, isSeat ? "ASK FIRST" : "open question", isSeat ? 95 : 60, seq++));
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
    const speaker = t.role === "user" ? "USER" : "ASSISTANT";
    const full = `${speaker}: ${t.content}`;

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
 * If a retrieved unit IS a JSON document, re-render it the way we render our own.
 *
 * The same spacing pass `stableJson` uses, so `[14, 500]` cannot be read as one
 * grouped figure — but that only covered stage outcomes. `retrieved[].text` is
 * caller-supplied and rendered raw, and a worker handing back a JSON document is
 * the intended use of that field, so the same phantom key was reachable by the
 * ordinary path: `{"legs":[14,500]}` certified a day rate of 14,500 that nobody
 * computed.
 *
 * Only text that actually parses is touched; anything else passes through
 * untouched, so prose and email bodies are unaffected.
 */
export function renderedRetrievedText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  try {
    // Parse only to CONFIRM it is JSON. The spacing is then applied to the
    // original text, because re-serialising silently rewrites the desk's data:
    // `JSON.parse` rounds 12345678901234567890 to …567000, turns 1e999 into
    // null, and drops the trailing zero from 14500.10. Changing a number in
    // order to check numbers is precisely backwards.
    JSON.parse(trimmed);
    return spaceSeparators(text);
  } catch {
    return text;
  }
}

/** Layer 2 — the current turn plus whatever retrieval was done for it. */
export function renderCurrentUnits(
  userMessage: string,
  retrieved: { id: string; kind: string; text: string; weight?: number }[] = [],
  messageId?: string,
): Unit[] {
  const full = `CURRENT TURN\nUSER: ${userMessage}`;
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
