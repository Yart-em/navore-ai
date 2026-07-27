import { z } from "zod";

/**
 * Response contracts for `api<T>()` — Market-Execution-SOW X11.5.
 *
 * `api<T>()` ends in `return body as T`. That cast is a claim the compiler
 * verifies nothing about: `tsc` only ever checked that the DEVELOPER'S BELIEF
 * about a payload was internally consistent, never that the server shared it.
 * Five bugs shipped through that gap, every one of them green in CI:
 *
 *  1. `quote.basis` is a `RateBasis` OBJECT (lib/negotiation/basis.ts), typed
 *     and rendered as a string → "Objects are not valid as a React child", and
 *     only on the GOOD path: an unknown basis rendered as the empty fallback, so
 *     the crash needed a SUCCESSFUL parse to happen at all.
 *  2. `corroboration` is written snake_case by the watcher (lib/watcher/run.ts:
 *     `{n_sources, single_source, label}`) and was read camelCase → every update
 *     card showed "0 sources" beside body text saying "3 sources".
 *  3. `source_refs` is an object keyed by source table (`{port_context_id: 12,
 *     prev_port_context_id: 11}`), not an array → `({}).length` is `undefined`,
 *     so the provenance chip was dead on 100% of rows and threw nothing.
 *  4. the thread P&C response's `already_released` is a `string[]` of
 *     `table:id`, typed `boolean` → `[]` is truthy, so EVERY confidentiality
 *     claim told the desk its records had already leaked.
 *  5. `market_contributions` has no `is_released` column (0033:128); PostgREST
 *     answered 42703, the error was discarded, and the guard it fed was
 *     permanently false.
 *
 * All five are TYPES THE SERVER NEVER AGREED TO, so every schema below is
 * derived from the ROUTE and the libs it calls — never from the component
 * interfaces, which are precisely the artefacts that were wrong.
 *
 * PERMISSIVENESS IS A CORRECTNESS PROPERTY HERE, not laziness. A schema that
 * false-positives gets deleted by the next person under deadline, and then it
 * protects nothing at all — so objects are `looseObject` (routes add fields;
 * `select("*")` returns columns no interface lists), open string sets stay
 * `z.string()`, and anything a route conditionally omits is `.optional()`.
 * What is pinned is exactly what the five bugs got wrong: object-vs-string,
 * object-vs-array, snake_case key names, and array-vs-boolean.
 */

// ---------------------------------------------------------------------------
// primitives
// ---------------------------------------------------------------------------

/**
 * A JSON object that is NOT an array — `z.record` rejects arrays, and that is
 * the entire point for `source_refs` / `linked_refs` / estimate blobs. Bug 3
 * was `.length` on a keyed object; `z.unknown()` or `z.any()` would have waved
 * it straight through, and `z.array(z.unknown())` would have enshrined it.
 */
const jsonObject = () => z.record(z.string(), z.unknown());

/**
 * Timestamps stay `z.string()`. Postgres hands back `+00`, `Z`, and 0–6 digits
 * of fractional seconds depending on the column and the driver; a datetime
 * regex here would fail on real rows, which is the false positive that gets the
 * whole check switched off.
 */
const timestamp = () => z.string();

// ---------------------------------------------------------------------------
// GET /api/data/updates — app/api/data/updates/route.ts
// Row shape is the route's projection; field TYPES come from the writer,
// lib/watcher/run.ts `deliver()`, which is the only thing that inserts here.
// ---------------------------------------------------------------------------

/**
 * BUG 2 LIVES HERE. The writer stores `{n_sources, single_source, label}`.
 * Required snake_case keys mean a camelCase payload fails on the missing keys —
 * `looseObject` tolerates `label` and anything added later without tolerating
 * the rename that made a card read "0 sources" under body text saying "3".
 */
export const Corroboration = z.looseObject({
  n_sources: z.number(),
  single_source: z.boolean(),
  label: z.string().optional(),
});

/** lib/watcher/impact.ts — null whenever no defensible number exists, which is
 *  the honesty rule, so `null` is a legitimate value and not a shape drift. */
export const Impact = z.looseObject({
  method: z.string(),
  delta_usd_per_mt: z.number(),
  direction: z.enum(["cost_up", "cost_down"]),
  basis: z.string(),
  assumed: z.array(z.string()),
});

export const ProactiveUpdate = z.looseObject({
  id: z.string(),
  desk_id: z.string().nullable(),
  topic: z.string(),
  event_key: z.string(),
  title: z.string(),
  body: z.string(),
  /** 1 | 2 | 3 today (`severity()` in lib/watcher/score.ts). Left as a number:
   *  a fourth level would be a product decision, not a contract violation. */
  severity: z.number(),
  corroboration: Corroboration,
  relevance: z.number(),
  impact: Impact.nullable().optional(),
  /** BUG 3. Keyed by source table, never a list. */
  source_refs: jsonObject(),
  created_at: timestamp(),
  read_at: timestamp().nullable(),
});

/**
 * Two shapes from one handler: the `count_only=1` branch returns
 * `{count, total, rows: []}` with no `note`, the feed branch returns
 * `{note, count, rows}` with no `total`. Both are legitimate, so both are
 * accepted — pinning either one would fail the other on every rail refresh.
 */
export const UpdatesFeed = z.looseObject({
  count: z.number(),
  total: z.number().optional(),
  note: z.string().optional(),
  rows: z.array(ProactiveUpdate),
});

// ---------------------------------------------------------------------------
// POST /api/negotiation/quote — app/api/negotiation/quote/route.ts
// ---------------------------------------------------------------------------

/**
 * BUG 1 LIVES HERE. `lib/negotiation/basis.ts` `RateBasis` — four nullable
 * fields, and the route passes `result.quote.basis.basis` straight through, so
 * what reaches the browser is the OBJECT. A component that rendered it as a
 * string crashed React, and only when the basis was known.
 */
export const RateBasis = z.looseObject({
  trip_type: z.string().nullable(),
  delivery: z.string().nullable(),
  redelivery_range: z.string().nullable(),
  delivery_position: z.string().nullable(),
});

/** lib/negotiation/verify.ts `Flagged<number>` — `sourced | assumed` rides with
 *  every number, and a caller that reads `.value` off it must be handed one. */
const Flagged = z.looseObject({
  value: z.number(),
  source: z.enum(["sourced", "assumed"]),
  note: z.string().optional(),
});

export const EngineAnchor = z.looseObject({
  breakeven: Flagged,
  implied_tce: Flagged.nullable(),
  unit: z.string(),
  engine_version: z.string(),
  graph_version: z.string().nullable(),
});

export const MarketAnchor = z.looseObject({
  level: z.number().nullable(),
  spread: z.number().nullable(),
  unit: z.string(),
  n_observations: z.number(),
  n_contributors: z.number(),
  as_of: timestamp().nullable(),
  basis_key: z.string().nullable(),
  unavailable: z.string().nullable(),
});

export const Verification = z.looseObject({
  /** `below_breakeven | thin | workable | strong | unverifiable`. Kept a string:
   *  a new verdict must not blank the card it is meant to appear on. */
  verdict: z.string(),
  vs_breakeven: z.number().nullable(),
  vs_breakeven_pct: z.number().nullable(),
  vs_market: z.number().nullable(),
  vs_market_pct: z.number().nullable(),
  market_z: z.number().nullable(),
  basis_note: z.string(),
  gaps: z.array(z.string()),
  engine: EngineAnchor,
  market: MarketAnchor,
});

export const LeverageFactor = z.looseObject({
  id: z.string(),
  label: z.string(),
  direction: z.enum(["us", "counterparty", "neutral"]),
  magnitude: z.number(),
  /** `known` is what separates a measured neutral from an absent one; a caller
   *  reading `magnitude` alone reads a defaulted zero as evidence. */
  known: z.boolean(),
  evidence: z.string(),
});

export const LeverageRead = z.looseObject({
  score: z.number().nullable(),
  factors: z.array(LeverageFactor),
  unknown: z.array(z.string()),
  summary: z.string(),
});

export const PricedOption = z.looseObject({
  kind: z.string(),
  value: z.number().nullable(),
  unit: z.string(),
  rationale: z.string(),
  derived_from: z.array(z.string()),
  source: z.enum(["sourced", "assumed"]),
  /** Only on walk_away, and the difference between a floor and a ceiling is the
   *  difference between refusing a good rate and accepting a bad one. */
  bound: z.enum(["floor", "ceiling"]).optional(),
  unavailable: z.string().nullable(),
});

export const StrategyOptions = z.looseObject({
  options: z.array(PricedOption),
  direction: z.string(),
  blocked: z.string().nullable(),
  engine_version: z.string(),
  stage_outcome_id: z.string().nullable().optional(),
});

export const HotQuoteResponse = z.looseObject({
  status: z.string(),
  quote: z.looseObject({
    id: z.string().nullable(),
    value: z.number().nullable(),
    unit: z.string().nullable(),
    currency: z.string().nullable(),
    firmness: z.enum(["firm", "indication"]),
    quoted_by: z.enum(["us", "counterparty"]),
    /** BUG 1 — object, not string. */
    basis: RateBasis,
    basis_known: z.boolean(),
    basis_gap: z.string().nullable(),
    confidence: z.number(),
  }),
  /** Null when no engine anchor existed; the route says so in `gaps`. */
  verification: Verification.nullable(),
  leverage: LeverageRead,
  strategy: StrategyOptions,
  stage_outcome_ids: jsonObject(),
  gaps: z.array(z.string()),
  timing: z.looseObject({ total_ms: z.number(), extraction_ms: z.number() }),
  copilot_version: z.string(),
  note: z.string().optional(),
});

// ---------------------------------------------------------------------------
// GET /api/estimates/revisions — app/api/estimates/revisions/route.ts
// Rows come back through `select("*")` (lib/estimates/revisions.ts loadChain),
// so the row schema MUST be loose or every added column breaks the card.
// ---------------------------------------------------------------------------

export const ClassifiedEdit = z.looseObject({
  field: z.string(),
  from: z.unknown(),
  to: z.unknown(),
  edit_class: z.string(),
  reason: z.string(),
  confident: z.boolean(),
});

export const RevisionRow = z.looseObject({
  id: z.string(),
  estimate_id: z.string(),
  parent_revision_id: z.string().nullable(),
  revision_no: z.number(),
  /** Voyage-v2 blobs: nine opaque top-level keys. Objects, never arrays — the
   *  route rejects an array body for exactly this reason. */
  inputs: jsonObject(),
  outputs: jsonObject(),
  edited_fields: z.array(ClassifiedEdit),
  /**
   * THE SAME DEFECT AS BUG 3, one table over, and already documented in
   * `RevisionRow`: this is `{field: {class, confident}}` and was declared
   * `Record<string, string>`, so a card testing `edit_classes[f] === "scenario"`
   * compiled clean and was false for every row ever written.
   */
  edit_classes: z.record(
    z.string(),
    z.looseObject({ class: z.string(), confident: z.boolean() }),
  ),
  engine_version: z.string().nullable(),
  graph_version: z.string().nullable(),
  source: z.string(),
  created_at: timestamp(),
  /** `select("*")` columns the ribbon needs to tell live from retracted. */
  tenant_id: z.string().optional(),
  confirmed: z.boolean().optional(),
  retracted_at: timestamp().nullable().optional(),
  retracted_by: z.string().nullable().optional(),
  retraction_reason: z.string().nullable().optional(),
});

export const RevisionChain = z.looseObject({
  estimate_id: z.string(),
  count: z.number(),
  total: z.number(),
  truncated: z.boolean(),
  /** Present ONLY when revision 0 was re-attached across a gap; its absence is
   *  what tells the ribbon it is contiguous, so it must stay optional. */
  gap_after_revision_no: z.number().optional(),
  head_revision_no: z.number().nullable(),
  revisions: z.array(RevisionRow),
});

// ---------------------------------------------------------------------------
// /api/chat/threads — app/api/chat/threads/route.ts
// ---------------------------------------------------------------------------

/** `listThreads` uses `select("*")`, so `private*` and anything 0033+ added
 *  arrive too. Loose, and the P&C columns are declared because the rail reads
 *  them; nothing here may go strict without breaking on the next migration. */
export const ThreadRow = z.looseObject({
  id: z.string(),
  tenant_id: z.string().optional(),
  desk_id: z.string().nullable(),
  title: z.string().nullable(),
  kind: z.string(),
  /** Object keyed by ref name (`negotiation_id`, `fixture_id`…), not a list —
   *  the P&C cascade indexes it by key. */
  linked_refs: jsonObject(),
  created_at: timestamp(),
  archived_at: timestamp().nullable().optional(),
  private: z.boolean().optional(),
  private_set_at: timestamp().nullable().optional(),
  private_reason: z.string().nullable().optional(),
});

export const ThreadList = z.looseObject({
  count: z.number(),
  /** The rail's "there are more" signal; a missing field reads as `false`, i.e.
   *  as a complete list, which is the wrong way for this one to fail. */
  truncated: z.boolean(),
  threads: z.array(ThreadRow),
});

/** The PATCH echo is `select("id, kind, private, private_set_at, linked_refs")`
 *  — a SUBSET of the row, so it gets its own schema rather than a nullable
 *  ThreadRow that would accept the full row's absence as normal. */
const ThreadPrivateEcho = z.looseObject({
  id: z.string(),
  kind: z.string().optional(),
  private: z.boolean(),
  private_set_at: timestamp().nullable(),
  linked_refs: jsonObject().optional(),
});

/**
 * PATCH /api/chat/threads — the P&C hatch. BUG 4 LIVES HERE.
 *
 * `already_released` is a list of `table:id` strings for rows whose
 * contribution had already left, and it was typed `boolean`. `[]` is truthy, so
 * the nothing-leaked case — the overwhelmingly common one — rendered as "these
 * records have already been released". A confidentiality product telling every
 * desk its data leaked is the worst available direction for this field to fail
 * in, which is why the type is pinned to an array and nothing else.
 */
export const ThreadPrivateResponse = z.looseObject({
  status: z.string(),
  already_private: z.boolean(),
  thread: ThreadPrivateEcho,
  cascaded_to: z.array(z.string()),
  already_released: z.array(z.string()),
  /** Only present when something did not apply — and the desk must see them,
   *  so the field is optional but never anything other than a list of strings. */
  warnings: z.array(z.string()).optional(),
  note: z.string().optional(),
});

/**
 * POST /api/market/private — BUG 5's client-visible half.
 *
 * The same field NAME as above with the opposite TYPE: here it is the boolean
 * "had this row already contributed a released row". Two endpoints, one name,
 * two types is what let a single hand-written `interface` compile against both.
 *
 * It is `z.boolean()` and NOT nullable/optional on purpose. The route now fails
 * CLOSED — a lookup it cannot complete is a 503, never a 200 carrying a
 * defaulted answer — so a 200 whose `already_released` is absent or null is the
 * discarded-error shape that made this guard permanently false, and it is
 * rejected here rather than coerced to `false` by the caller.
 */
export const MarketPrivateResponse = z.looseObject({
  status: z.string(),
  private: z.boolean(),
  audited: z.boolean(),
  already_released: z.boolean(),
});

// ---------------------------------------------------------------------------
// /api/market/consent — app/api/market/consent/route.ts
// ---------------------------------------------------------------------------

/** lib/market/participation.ts. Both halves are carried separately so a gated
 *  firm can be told WHICH one it has not met; a caller reading a top-level
 *  `allowed` off this response gets `undefined` — a gate that is permanently
 *  shut and never explains itself. The nesting is therefore part of the
 *  contract, not a detail. */
export const MarketAccess = z.looseObject({
  inbox_connected: z.boolean(),
  terms_accepted: z.boolean(),
  allowed: z.boolean(),
});

export const MarketConsentStatus = z.looseObject({
  accepted_at: timestamp().nullable(),
  terms_version: z.string(),
  market_access: MarketAccess,
});

export const MarketConsentAccepted = z.looseObject({
  status: z.string(),
  accepted_at: timestamp(),
  /** The idempotent branch returns `already`; the fresh one returns `audited`
   *  and `renewed`. Neither is universal, so neither may be required. */
  already: z.boolean().optional(),
  audited: z.boolean().optional(),
  renewed: z.boolean().optional(),
});

// ---------------------------------------------------------------------------
// the check itself
// ---------------------------------------------------------------------------

export interface ContractIssue {
  /** Dotted zod path, e.g. `rows.0.corroboration.n_sources`. */
  path: string;
  code: string;
  message: string;
}

export interface ContractViolation {
  /** Request path only. */
  endpoint: string;
  issues: ContractIssue[];
}

/**
 * PATHS AND CODES ONLY — NEVER VALUES.
 *
 * X11.5 scopes Sentry to "tenant id only — no content", and these payloads are
 * negotiation quotes, thread titles and extracted evidence. `zod`'s own
 * `error.message` embeds the received value for several issue codes, so the
 * issue list is rebuilt field by field rather than forwarded.
 */
function toIssues(error: z.ZodError): ContractIssue[] {
  return error.issues.map((i) => ({
    path: i.path.length > 0 ? i.path.join(".") : "(root)",
    code: i.code,
    message: i.message,
  }));
}

export function formatIssues(issues: ContractIssue[]): string {
  return issues.map((i) => `${i.path}: ${i.message} [${i.code}]`).join("; ");
}

/** Thrown in development only. Production degrades — see `checkResponse`. */
export class ApiContractError extends Error {
  constructor(readonly violation: ContractViolation) {
    super(
      `${violation.endpoint} returned a shape its contract does not allow — ` +
      formatIssues(violation.issues),
    );
    this.name = "ApiContractError";
  }
}

type ContractReporter = (violation: ContractViolation) => void;

let reporter: ContractReporter | null = null;

/**
 * THE SENTRY SEAM. X11.5 wires `captureException` here in one line, from
 * wherever the client SDK is initialised.
 *
 * A named setter rather than an import, because `@sentry/nextjs` is not in the
 * tree yet and a module that imports it does not build — which would take the
 * dev-mode check down with it and leave the bug class unguarded in exactly the
 * window this was written to close.
 */
export function setContractViolationReporter(fn: ContractReporter | null): void {
  reporter = fn;
}

export function reportContractViolation(violation: ContractViolation): void {
  // Logged whether or not a reporter is installed: before Sentry lands, the
  // browser console is the only record, and a silent violation is the same
  // failure this whole file exists to end.
  console.error(`[api:contract] ${violation.endpoint}`, violation.issues);
  if (!reporter) return;
  try {
    reporter(violation);
  } catch {
    // A broken error reporter must not become the error. Swallowed knowingly.
  }
}

/**
 * Validate one response against its contract.
 *
 * DEV IS FATAL, PROD IS NOT, and the asymmetry is the design:
 *
 *  - In development a drift throws `ApiContractError`. A `console.warn` would
 *    be scrolled past — all five bugs above shipped past a UI that looked
 *    approximately right — so the check has to stop the page.
 *  - In production it reports and returns the body UNVALIDATED. A shape drift
 *    must degrade, not white-screen a broker mid-negotiation: the four priced
 *    options with one wrong field still beat a blank pane while the owner waits.
 *
 * `dev` is injectable so the two behaviours are testable without mutating
 * NODE_ENV, which under a bundler is a build-time constant and not writable.
 */
export function checkResponse<S extends z.ZodType>(
  endpoint: string,
  schema: S,
  body: unknown,
  opts: { dev?: boolean } = {},
): z.output<S> {
  const parsed = schema.safeParse(body);
  // Every object schema here is `looseObject`, so the parsed value carries the
  // unknown keys through; returning it rather than `body` is what makes the
  // success path actually validated instead of re-cast.
  if (parsed.success) return parsed.data as z.output<S>;

  const violation: ContractViolation = { endpoint, issues: toIssues(parsed.error) };
  if (opts.dev ?? isDevMode()) throw new ApiContractError(violation);
  reportContractViolation(violation);
  return body as z.output<S>;
}

/**
 * `process.env.NODE_ENV` is inlined by the bundler into the client bundle, so
 * this is a build-time constant in the browser and not a runtime env read.
 * Guarded anyway: a non-Next consumer of this module (the test runner) has a
 * `process`, a bare `<script>` would not.
 */
export function isDevMode(): boolean {
  return typeof process !== "undefined" && process.env?.NODE_ENV !== "production";
}
