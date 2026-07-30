/**
 * F14 conversation memory — the typed vocabulary.
 *
 * The organising idea (SOW F14): *artifacts are the memory, not the prose*.
 * Almost everything that matters in a thread is already a row with an id — a
 * plan, a context pack, an engine run, a candidate set, a draft. Conversation
 * memory is therefore mostly **references to structured objects**, thinly
 * wrapped in prose, which is why an idle thread rehydrates in a few hundred
 * tokens instead of a replayed transcript.
 *
 * Everything here is data, never narration. `thread_state` in particular is
 * FIELDS, NOT A PROSE BLOB: compaction is extraction into a closed schema, so
 * a later round physically cannot "forget" a constraint the way a re-summarised
 * paragraph can.
 */

/**
 * `voyage` per Market-Execution-SOW X5.1 — one thread per voyage, chat-first IA.
 */
export type ThreadKind =
  | "brief" | "negotiation" | "matching" | "estimate" | "voyage" | "adhoc";
export type ChatRole = "user" | "assistant";

export type StageKind =
  | "retrieval_plan"
  | "context_pack"
  | "engine_run"
  | "candidate_set"
  | "leverage_read"
  | "strategy"
  | "draft"
  | "turn_usage"
  | "file_ingest";

export const STAGE_KINDS: readonly StageKind[] = [
  "retrieval_plan", "context_pack", "engine_run", "candidate_set",
  "leverage_read", "strategy", "draft", "turn_usage", "file_ingest",
];

/**
 * Which seat this desk is in (Voyage-Estimator-Spec §2.6b). Verdict, breakeven
 * and negotiation direction all key off it, so it is a first-class field rather
 * than something re-inferred per turn.
 */
export type ActingFor = "charterer" | "owner" | "operator" | `broker_for_${string}`;

/**
 * How `acting_for` was arrived at, carried so the window can say so.
 *
 * A wrong seat inverts verdict, breakeven and negotiation direction, so an
 * inferred seat must never read like a confirmed one. `model` is explicitly
 * marked unconfirmed until a human touches it.
 */
export interface SeatProvenance {
  source: "model" | "user";
  confidence: number;
  model_id?: string | null;
  evidence?: string | null;
  decided_at: string;
  confirmed_by_user: boolean;
}

/**
 * Where a typed fact came from. `user_chat` is the trusted lane: the desk is
 * the one principal we trust, so its own chat statements skip the injection
 * screen — but they still land as typed, sourced facts, never as loose prose.
 */
export type StateSource = "user_chat" | "extracted" | "engine" | "worker" | "correction";

export interface StateItem {
  /** Stable within the thread. Append-only enforcement keys off this. */
  id: string;
  /**
   * Set when the desk taps "this is wrong". The item is NEVER removed — the
   * append-only trigger keys on id presence, so retraction is a field change and
   * the row still records what was believed and when.
   *
   * A retracted item is excluded from the window AND from conservation evidence:
   * something we no longer carry cannot be the reason a turn was folded away.
   */
  retracted_at?: string | null;
  retracted_by?: string | null;
  retraction_reason?: string | null;
  /** Named slot in the closed schema — never free-form. */
  slot: string;
  /** The human-readable statement of the obligation. */
  text: string;
  source: StateSource;
  /** Message this came from, so every item is traceable to a turn. */
  message_id: string | null;
  stated_at: string;
}

/** A constraint the desk stated ("charterer needs max age 15"). Append-only. */
export interface Constraint extends StateItem {
  value?: number | string | null;
  unit?: string | null;
}

/** A decision taken in-thread ("we go with the Alpha at 12.5"). Append-only. */
export type Decision = StateItem;

/** Something we promised ("I'll come back with the estimate today"). Append-only. */
export type Commitment = StateItem;

/** Open questions may legitimately close, so they are the one mutable list. */
export interface OpenQuestion extends StateItem {
  answered_at?: string | null;
  answered_by_message_id?: string | null;
}

/** A vessel/port/company the thread is about. */
export interface Entity {
  id: string;
  kind: "vessel" | "port" | "company" | "cargo" | "cell" | "other";
  label: string;
  /** Canonical id when resolved — imo, unlocode, uuid. Null while ambiguous. */
  ref: string | null;
  message_id: string | null;
}

export interface ThreadState {
  thread_id: string;
  intent: string | null;
  acting_for: ActingFor | null;
  acting_for_provenance: SeatProvenance | null;
  entities: Entity[];
  constraints: Constraint[];
  decisions: Decision[];
  commitments: Commitment[];
  open_questions: OpenQuestion[];
  compacted_through_message_id: string | null;
  /**
   * Turns the conservation check refused to fold, retained by reference.
   *
   * Without this the cursor had to stop at the first unfoldable turn, and since
   * the backlog read always starts AT the cursor, one early turn with a bare
   * number froze compaction for the whole thread — every later turn stayed
   * outside state, outside the window, and unmarked. Pinning lets the cursor
   * drain the backlog while the unfoldable turns stay explicitly carried.
   */
  pinned_message_ids: string[];
  /**
   * Row version, for optimistic concurrency. Set by the DB trigger on every
   * update; callers pass it back to prove they mutated the state they read.
   */
  updated_at?: string | null;
}

export function emptyThreadState(threadId: string): ThreadState {
  return {
    thread_id: threadId,
    intent: null,
    acting_for: null,
    acting_for_provenance: null,
    entities: [],
    constraints: [],
    decisions: [],
    commitments: [],
    open_questions: [],
    compacted_through_message_id: null,
    pinned_message_ids: [],
    updated_at: null,
  };
}

export interface ChatMessage {
  id: string;
  thread_id: string;
  role: ChatRole;
  content: string;
  outcome_ids: string[];
  created_at: string;
}

export interface StageOutcome {
  id: string;
  thread_id: string | null;
  kind: StageKind;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface ClientProfileDigest {
  desk_id: string | null;
  lanes: { lane: string; n: number }[];
  cargoes: string[];
  active_inquiries: {
    id: string;
    label: string;
    load_port?: string | null;
    disch_port?: string | null;
    load_region?: string | null;
    disch_region?: string | null;
  }[];
  watched_ports: string[];
  /**
   * The market cells this desk trades, from `client_profiles.watched_cells`.
   *
   * Not rendered into the profile digest — it is ids, which say nothing to a
   * model. It is here because it is the SCOPE of the sibling lane: "what is the
   * rest of the firm seeing" is only answerable, and only relevant, for the
   * cells this desk actually works.
   */
  watched_cells: number[];
  vocabulary: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/**
 * Degrade forms, widest to narrowest. Each is a COMPLETE, VALID representation
 * of the artifact — shrinking swaps one whole form for a smaller whole form.
 * JSON is never string-truncated, so the model never sees half an object and
 * infers the rest.
 */
export type DegradeForm = "full" | "digest" | "line" | "ref";

export const DEGRADE_LADDER: readonly DegradeForm[] = ["full", "digest", "line", "ref"];

/** One admissible unit. The assembler takes it whole at some form, or not at all. */
export interface Unit {
  /** Stable id used in elision markers so anything dropped is one call away. */
  id: string;
  kind: string;
  /** Rendered text per available form. Missing forms are simply not offered. */
  forms: Partial<Record<DegradeForm, string>>;
  /**
   * Ordering key within a layer. Higher is admitted first. Ties break on id so
   * assembly is deterministic across processes.
   */
  weight: number;
  /**
   * Emission order, when it differs from admission order. Recent turns are
   * admitted newest-first (the newest matters most under pressure) but must be
   * emitted oldest-first, or the transcript reads backwards.
   */
  seq?: number;
}

export interface Elision {
  layer: string;
  id: string;
  kind: string;
  /** The form we fell back to, or null when the unit was dropped entirely. */
  degraded_to: DegradeForm | null;
  marker: string;
}

export interface LayerPlan {
  name: string;
  priority: number;
  cap_tokens: number;
  used_tokens: number;
  admitted: { id: string; form: DegradeForm }[];
  elided: Elision[];
  text: string;
}

export interface AssembledContext {
  assembler_version: string;
  budget_tokens: number;
  used_tokens: number;
  layers: LayerPlan[];
  elisions: Elision[];
  /** The prompt, stable-prefix first so the cache is never invalidated by trimming. */
  prompt: string;
}
