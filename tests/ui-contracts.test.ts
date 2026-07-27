/**
 * X11.5 — the `api<T>()` response contracts.
 *
 * The value of a runtime schema is entirely in whether it would have caught the
 * bugs that produced it. Five shipped through `return body as T`, every one of
 * them invisible to `tsc` and green in CI, so each gets the same pair here: the
 * REAL malformed payload must be rejected, and the shape the route actually
 * emits must pass. A schema that only does the second half is decoration.
 *
 * The correct fixtures are built from the ROUTES and their writers
 * (lib/watcher/run.ts, lib/negotiation/*, lib/estimates/revisions.ts,
 * lib/chat/store.ts, lib/market/participation.ts) — never from the component
 * interfaces, which are the artefacts that were wrong.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiContractError,
  Corroboration,
  HotQuoteResponse,
  MarketConsentStatus,
  MarketPrivateResponse,
  ProactiveUpdate,
  RevisionChain,
  ThreadList,
  ThreadPrivateResponse,
  UpdatesFeed,
  checkResponse,
  formatIssues,
  reportContractViolation,
  setContractViolationReporter,
  type ContractViolation,
} from "@/lib/ui/contracts";

/** Assert a schema rejects, and that the failure NAMES the field — an issue
 *  path is the difference between a caught bug and a mystery. */
function rejects(schema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } },
                 payload: unknown, expectPath: string, why: string): void {
  const r = schema.safeParse(payload) as { success: boolean; error?: { issues: { path: PropertyKey[] }[] } };
  assert.equal(r.success, false, why);
  const paths = (r.error?.issues ?? []).map((i) => (i.path.length > 0 ? i.path.join(".") : "(root)"));
  assert.ok(
    paths.some((p) => p === expectPath || p.startsWith(`${expectPath}.`)),
    `expected an issue at "${expectPath}", got ${JSON.stringify(paths)}`,
  );
}

function passes(schema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } },
                payload: unknown, why: string): void {
  const r = schema.safeParse(payload) as { success: boolean; error?: { issues: unknown[] } };
  assert.ok(r.success, `${why} — ${JSON.stringify(r.error?.issues ?? [])}`);
}

// ---------------------------------------------------------------------------
// fixtures — what the routes actually return
// ---------------------------------------------------------------------------

/** lib/watcher/run.ts `deliver()` is the only writer of proactive_updates. */
const UPDATE_ROW = {
  id: "0a1e0f2c-1111-4222-8333-444455556666",
  desk_id: "9b8c7d6e-2222-4333-8444-555566667777",
  topic: "port_congestion",
  event_key: "port_congestion:EGALY:412",
  title: "Alexandria: congestion 3→6 days",
  body: "Congestion at Alexandria moved from 3 to 6 waiting days (+3). Corroboration: 3 sources.",
  severity: 2,
  corroboration: { n_sources: 3, single_source: false, label: "3 sources" },
  relevance: 0.72,
  impact: {
    method: "first-order",
    delta_usd_per_mt: 0.41,
    direction: "cost_up",
    basis: "DA delta over stem",
    assumed: ["stem 30,000 mt (no active-inquiry quantity)"],
  },
  source_refs: { port_context_id: 412, prev_port_context_id: 397 },
  created_at: "2026-07-27T09:14:02.118+00:00",
  read_at: null,
};

const QUOTE_RESPONSE = {
  status: "ok",
  quote: {
    id: "11112222-3333-4444-8555-666677778888",
    value: 14500,
    unit: "usd_per_day",
    currency: "USD",
    firmness: "firm",
    quoted_by: "counterparty",
    // lib/negotiation/basis.ts RateBasis — an OBJECT, four nullable fields.
    basis: {
      trip_type: "trip_out",
      delivery: "aps",
      redelivery_range: "spore-japan",
      delivery_position: "Singapore",
    },
    basis_known: true,
    basis_gap: null,
    confidence: 0.82,
  },
  verification: {
    verdict: "workable",
    vs_breakeven: 900,
    vs_breakeven_pct: 0.066,
    vs_market: -300,
    vs_market_pct: -0.02,
    market_z: -0.4,
    basis_note: "compared on trip_out / aps",
    gaps: [],
    engine: {
      breakeven: { value: 13600, source: "sourced" },
      implied_tce: { value: 14100, source: "assumed", note: "defaulted port costs" },
      unit: "usd_per_day",
      engine_version: "voyage-v2.3",
      graph_version: null,
    },
    market: {
      level: 14800,
      spread: 750,
      unit: "usd_per_day",
      n_observations: 9,
      n_contributors: 4,
      as_of: "2026-07-27T06:00:00Z",
      basis_key: "trip_out|aps",
      unavailable: null,
    },
  },
  leverage: {
    score: 0.18,
    factors: [
      { id: "alternatives", label: "Alternative ships", direction: "us", magnitude: 0.5, known: true, evidence: "4 candidates" },
    ],
    unknown: ["counterparty_concession_rate"],
    summary: "Marginally ours.",
  },
  strategy: {
    options: [
      {
        kind: "counter",
        value: 15200,
        unit: "usd_per_day",
        rationale: "Opens above breakeven with room to concede.",
        derived_from: ["engine.breakeven", "market.level"],
        source: "sourced",
        unavailable: null,
      },
      {
        kind: "walk_away",
        value: 13600,
        unit: "usd_per_day",
        rationale: "Breakeven floor.",
        derived_from: ["engine.breakeven"],
        source: "sourced",
        bound: "floor",
        unavailable: null,
      },
    ],
    direction: "hold_up",
    blocked: null,
    engine_version: "negotiation-options-v1",
  },
  stage_outcome_ids: { context_pack: "aaaa1111-2222-4333-8444-555566667777" },
  gaps: [],
  timing: { total_ms: 1840, extraction_ms: 910 },
  copilot_version: "copilot-v1.2",
  note: "Draft-first: nothing here has been sent.",
};

const REVISION_ROW = {
  id: "cccc1111-2222-4333-8444-555566667777",
  estimate_id: "dddd1111-2222-4333-8444-555566667777",
  parent_revision_id: null,
  revision_no: 0,
  inputs: { v: { dwt: 63000 }, b: { pFo: 620 } },
  outputs: { tce: 14200 },
  edited_fields: [
    { field: "b.pFo", from: 600, to: 620, edit_class: "market_correction", reason: "bunker price", confident: true },
  ],
  // `{field: {class, confident}}` — objects, not strings. See RevisionRow.
  edit_classes: { "b.pFo": { class: "market_correction", confident: true } },
  engine_version: "voyage-v2.3",
  graph_version: null,
  source: "ui_card",
  created_at: "2026-07-27T09:00:00Z",
  tenant_id: "eeee1111-2222-4333-8444-555566667777",
  confirmed: false,
  retracted_at: null,
};

const THREAD_ROW = {
  id: "ffff1111-2222-4333-8444-555566667777",
  tenant_id: "eeee1111-2222-4333-8444-555566667777",
  desk_id: null,
  title: "Alpha / Santos-Qingdao",
  kind: "negotiation",
  linked_refs: { negotiation_id: "11112222-3333-4444-8555-666677778888" },
  created_at: "2026-07-27T08:00:00Z",
  archived_at: null,
  private: false,
  private_set_at: null,
  private_reason: null,
};

// ---------------------------------------------------------------------------
// BUG 1 — quote.basis is a RateBasis object, not a string
// ---------------------------------------------------------------------------

test("bug 1: quote.basis rendered as a string is a shape violation, not a render bug", () => {
  passes(HotQuoteResponse, QUOTE_RESPONSE, "the route's own response must pass");

  // What the component believed: `basis: "trip out via aps"`. React threw
  // "Objects are not valid as a React child" — and ONLY when the basis parsed,
  // because an unknown basis rendered as the empty fallback and never crashed.
  rejects(
    HotQuoteResponse,
    { ...QUOTE_RESPONSE, quote: { ...QUOTE_RESPONSE.quote, basis: "trip out via aps" } },
    "quote.basis",
    "a string basis must be rejected",
  );

  // The unknown-basis path is the one that LOOKED fine; it still has to be an
  // object, or the check would only fire on the case that already crashed.
  passes(
    HotQuoteResponse,
    {
      ...QUOTE_RESPONSE,
      quote: {
        ...QUOTE_RESPONSE.quote,
        basis: { trip_type: null, delivery: null, redelivery_range: null, delivery_position: null },
        basis_known: false,
        basis_gap: "trip type not stated",
      },
      gaps: ["rate basis unresolved (trip type not stated)"],
    },
    "an all-null basis is a legitimate RateBasis",
  );
});

// ---------------------------------------------------------------------------
// BUG 2 — corroboration is snake_case; it was read camelCase
// ---------------------------------------------------------------------------

test("bug 2: camelCase corroboration is rejected, snake_case passes", () => {
  passes(ProactiveUpdate, UPDATE_ROW, "the watcher's own row must pass");

  // The card read `{nSources, singleSource}` and rendered "0 sources" next to a
  // body string saying "3 sources". Nothing threw; the two halves of one row
  // simply disagreed on screen.
  rejects(
    ProactiveUpdate,
    { ...UPDATE_ROW, corroboration: { nSources: 3, singleSource: false } },
    "corroboration.n_sources",
    "camelCase corroboration must be rejected",
  );
  rejects(Corroboration, { nSources: 1, singleSource: true }, "n_sources", "on the leaf schema too");

  // `label` is written by the watcher and consumed by nothing required — the
  // schema tolerates its absence rather than failing rows the API really sends.
  passes(
    ProactiveUpdate,
    { ...UPDATE_ROW, corroboration: { n_sources: 1, single_source: true } },
    "label is optional",
  );
});

// ---------------------------------------------------------------------------
// BUG 3 — source_refs is a keyed object, not an array
// ---------------------------------------------------------------------------

test("bug 3: source_refs as an array is rejected; the keyed object passes", () => {
  // `({}).length` is undefined, so the provenance chip was dead on 100% of rows
  // and never threw — the failure mode a type annotation cannot reach.
  rejects(
    ProactiveUpdate,
    { ...UPDATE_ROW, source_refs: [{ port_context_id: 412 }] },
    "source_refs",
    "an array of refs must be rejected",
  );
  rejects(ProactiveUpdate, { ...UPDATE_ROW, source_refs: [] }, "source_refs", "including an empty array");

  for (const refs of [
    { route_risk_event_id: 88 },
    { port_context_id: 412, prev_port_context_id: 397 },
    { market_index_snapshot_id: 5501 },
  ]) {
    passes(ProactiveUpdate, { ...UPDATE_ROW, source_refs: refs }, "every shape lib/watcher/detect.ts writes");
  }

  // The feed wrapper carries both branches of the handler.
  passes(UpdatesFeed, { note: "informational only", count: 1, rows: [UPDATE_ROW] }, "the feed branch");
  passes(UpdatesFeed, { count: 7, total: 7, rows: [] }, "the count_only branch");
  rejects(UpdatesFeed, { count: 1, rows: UPDATE_ROW }, "rows", "a bare row where a list belongs");
});

// ---------------------------------------------------------------------------
// BUG 4 — already_released is string[] on the thread P&C route
// ---------------------------------------------------------------------------

test("bug 4: a boolean already_released is rejected on the thread P&C response", () => {
  const clean = {
    status: "private",
    already_private: false,
    thread: { id: THREAD_ROW.id, kind: "negotiation", private: true, private_set_at: "2026-07-27T09:20:00Z", linked_refs: THREAD_ROW.linked_refs },
    cascaded_to: ["negotiations:11112222-3333-4444-8555-666677778888"],
    already_released: [],
    note: "This thread and the deal rows it points at will not release.",
  };
  passes(ThreadPrivateResponse, clean, "nothing leaked — the common case");

  // Typed `boolean`. `[]` is truthy, so this response — the one where NOTHING
  // leaked — told the desk its records had already been released. A
  // confidentiality product cannot fail in that direction.
  rejects(ThreadPrivateResponse, { ...clean, already_released: false }, "already_released", "boolean false");
  rejects(ThreadPrivateResponse, { ...clean, already_released: true }, "already_released", "boolean true");

  // The populated case still passes, with its warnings.
  passes(
    ThreadPrivateResponse,
    {
      ...clean,
      already_private: true,
      already_released: ["fixtures:aaaa1111-2222-4333-8444-555566667777"],
      warnings: ["evidence 1234 was NOT marked private (no such row for this tenant)"],
    },
    "rows that had already contributed",
  );
});

// ---------------------------------------------------------------------------
// BUG 5 — the release guard fed by a discarded query error
// ---------------------------------------------------------------------------

test("bug 5: a release guard that is absent or null is rejected, never coerced to false", () => {
  const ok = { status: "ok", private: true, audited: true, already_released: false };
  passes(MarketPrivateResponse, ok, "a determined answer");
  passes(MarketPrivateResponse, { ...ok, already_released: true }, "a determined positive answer");

  // `market_contributions` has no `is_released` column (0033:128). PostgREST
  // answered 42703, the error was discarded, and the guard was permanently
  // false — so the 409 that protects already-released data could never fire.
  // The route now fails CLOSED with a 503, which means a 200 that OMITS the
  // answer, or carries it as null, is the discarded-error shape. Rejected here
  // rather than read as "nothing has left".
  rejects(MarketPrivateResponse, { status: "ok", private: true, audited: true }, "already_released", "absent guard");
  rejects(MarketPrivateResponse, { ...ok, already_released: null }, "already_released", "null guard");

  // And the empty body `api()` produces from a 200 with no content — `body as T`
  // typed `null` as the response, which is where every downstream guard on a
  // missing field silently becomes false.
  for (const empty of [null, undefined, "", 0]) {
    rejects(MarketPrivateResponse, empty, "(root)", `an empty body (${JSON.stringify(empty)}) is not a response`);
  }
});

// ---------------------------------------------------------------------------
// the remaining required contracts
// ---------------------------------------------------------------------------

test("estimate revisions: edit_classes is {field: {class, confident}}, not {field: string}", () => {
  const chain = {
    estimate_id: REVISION_ROW.estimate_id,
    count: 1,
    total: 1,
    truncated: false,
    head_revision_no: 0,
    revisions: [REVISION_ROW],
  };
  passes(RevisionChain, chain, "the route's own chain");

  // The same defect as bug 3, one table over, and already documented on
  // `RevisionRow`: declared Record<string,string> while the writer stored
  // objects, so `edit_classes[f] === "scenario"` compiled clean and was false
  // for every row ever written.
  rejects(
    RevisionChain,
    { ...chain, revisions: [{ ...REVISION_ROW, edit_classes: { "b.pFo": "market_correction" } }] },
    "revisions.0.edit_classes.b.pFo",
    "a flat string map must be rejected",
  );
  // Blobs are keyed objects; the route rejects an array body for the same reason.
  rejects(
    RevisionChain,
    { ...chain, revisions: [{ ...REVISION_ROW, inputs: [{ dwt: 63000 }] }] },
    "revisions.0.inputs",
    "an array blob",
  );
  // Truncated chains re-attach revision 0 across a gap; the marker is optional
  // and its ABSENCE is what tells the ribbon it is contiguous.
  passes(RevisionChain, { ...chain, count: 2, total: 240, truncated: true, gap_after_revision_no: 0, revisions: [REVISION_ROW, { ...REVISION_ROW, revision_no: 239 }] }, "the truncated branch");
});

test("thread list: select(\"*\") columns pass, a missing truncated flag does not", () => {
  passes(ThreadList, { count: 1, truncated: false, threads: [THREAD_ROW] }, "the rail's own payload");
  // A column added by the next migration must NOT break the rail.
  passes(ThreadList, { count: 1, truncated: false, threads: [{ ...THREAD_ROW, some_new_column: 7 }] }, "loose by design");
  // `truncated` missing reads as false — "this is the whole list" — which is the
  // wrong direction for a rail that has no cursor to page with.
  rejects(ThreadList, { count: 1, threads: [THREAD_ROW] }, "truncated", "a missing truncation flag");
  rejects(ThreadList, { count: 1, truncated: false, threads: { ...THREAD_ROW } }, "threads", "a bare thread");
});

test("market consent: market_access is nested, and a flattened one is rejected", () => {
  passes(
    MarketConsentStatus,
    {
      accepted_at: "2026-07-20T12:00:00Z",
      terms_version: "market-terms-v1",
      market_access: { inbox_connected: true, terms_accepted: true, allowed: true },
    },
    "an accepted tenant",
  );
  passes(
    MarketConsentStatus,
    {
      accepted_at: null,
      terms_version: "market-terms-v1",
      market_access: { inbox_connected: true, terms_accepted: false, allowed: false },
    },
    "a gated tenant naming its unmet half",
  );
  // A caller reading a top-level `allowed` gets undefined: a gate that is
  // permanently shut and never says why — the unexplained-empty-market failure
  // lib/market/participation.ts exists to prevent.
  rejects(
    MarketConsentStatus,
    { accepted_at: null, terms_version: "market-terms-v1", allowed: false },
    "market_access",
    "a flattened access object",
  );
});

// ---------------------------------------------------------------------------
// the check's own behaviour: dev fatal, prod degraded
// ---------------------------------------------------------------------------

test("dev throws with the full issue path; prod reports and returns the body", () => {
  const bad = { ...UPDATE_ROW, corroboration: { nSources: 3, singleSource: false } };

  assert.throws(
    () => checkResponse("/api/data/updates", ProactiveUpdate, bad, { dev: true }),
    (e: unknown) => {
      assert.ok(e instanceof ApiContractError, "dev must throw ApiContractError");
      assert.match(e.message, /\/api\/data\/updates/);
      // The PATH is the whole diagnostic value — an "invalid input" with no
      // field name is the same dead end as the original bug.
      assert.match(formatIssues(e.violation.issues), /corroboration\.n_sources/);
      return true;
    },
  );

  const seen: ContractViolation[] = [];
  setContractViolationReporter((v) => seen.push(v));
  try {
    // Production must NOT white-screen a broker mid-negotiation: the drifted
    // body comes back, degraded, and the violation goes to the reporter.
    const out = checkResponse("/api/data/updates", ProactiveUpdate, bad, { dev: false });
    assert.equal(out, bad, "prod returns the body rather than throwing");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].endpoint, "/api/data/updates");
    assert.ok(seen[0].issues.some((i) => i.path === "corroboration.n_sources"));
  } finally {
    setContractViolationReporter(null);
  }
});

test("a violation report carries paths and codes, never payload values", () => {
  const seen: ContractViolation[] = [];
  setContractViolationReporter((v) => seen.push(v));
  try {
    checkResponse(
      "/api/chat/threads",
      ThreadList,
      { count: 1, truncated: false, threads: [{ ...THREAD_ROW, title: 12345, private_reason: "MV ALPHA fixture, charterer Cargill" }] },
      { dev: false },
    );
    const blob = JSON.stringify(seen);
    // X11.5 scopes Sentry to ids only, no content. These payloads are thread
    // titles, quotes and extracted evidence; a reporter that forwards them
    // turns an error tracker into an unreviewed data export.
    assert.ok(!blob.includes("Cargill"), "no payload values in the report");
    assert.ok(!blob.includes("Alpha"), "not even from an untouched sibling field");
    assert.ok(blob.includes("threads.0.title"), "but the path is named");
  } finally {
    setContractViolationReporter(null);
  }
});

test("a throwing reporter never becomes the error it was reporting", () => {
  setContractViolationReporter(() => { throw new Error("sentry is down"); });
  try {
    assert.doesNotThrow(() =>
      reportContractViolation({ endpoint: "/api/market/consent", issues: [{ path: "market_access", code: "invalid_type", message: "expected object" }] }));
  } finally {
    setContractViolationReporter(null);
  }
});

test("a valid response is returned validated, with unknown keys intact", () => {
  // `looseObject` everywhere: the parsed value is what came back, not a
  // stripped copy. A schema that silently dropped a field the route added would
  // be a new instance of the bug class it exists to close.
  const withExtra = { count: 1, truncated: false, threads: [THREAD_ROW], server_time: "2026-07-27T09:30:00Z" };
  const out = checkResponse("/api/chat/threads", ThreadList, withExtra, { dev: true });
  assert.equal(out.count, 1);
  assert.equal((out as Record<string, unknown>).server_time, "2026-07-27T09:30:00Z");
  assert.equal(out.threads[0].linked_refs.negotiation_id, THREAD_ROW.linked_refs.negotiation_id);
});
