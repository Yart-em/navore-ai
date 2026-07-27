import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  authenticateOperator,
  fetchAllPrivate,
  logOpsView,
  privateDenylist,
  isPrivateDerivative,
} from "@/lib/ops/auth";
import { numberParam } from "@/lib/http-query";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * GET /api/ops/flows — cockpit tab 3 (Market-Execution-SOW X11.3.3), the
 * activation funnel. Same X11.1 shape as `/api/ops/tenants` and
 * `/api/ops/activity`: authenticate, log the read before the first data query,
 * metadata only, nothing derived from a P&C-flagged thread.
 *
 * Every stage is derived from a LEDGER TIMESTAMP on a real table — X11.6's rule
 * that flows come from the ledger and never from a client-side tracker. No stage
 * is inferred from another and none is guessed.
 *
 * THE DISTINCTION THIS ROUTE IS BUILT AROUND: `not_reached` and `unknown` are
 * different answers and only one of them is a churn signal.
 *   - `not_reached` — the table was read successfully and holds no qualifying
 *     row. The desk really has not got there. Actionable.
 *   - `unknown` — the derivation could not be made: the stage has no timestamp
 *     column anywhere in the schema, or its query failed. NOT a churn signal,
 *     and a funnel that renders it as a stall sends someone to phone a desk that
 *     is doing fine, while the actual stalls sit next to it looking identical.
 * `stall` is therefore suppressed — reported as unknown — whenever the first gap
 * in the funnel is an `unknown`, because "stuck at stage S" is a claim that S
 * was not reached, and that is exactly what is not known.
 *
 * The one stage the schema cannot date is `first_outreach_approved`:
 * `outreach_log` has `approved_by` and `status` but NO approval timestamp
 * (0001 + 0023 + 0032 — `sent_at` is the send, which is a different event and a
 * later one). Reached-ness is readable from the row; the WHEN is recovered
 * best-effort from the ledger's `outreach:approve` entries, and reported as
 * unknown when the ledger scan does not reach back far enough. See
 * `approvalTimestamps`.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tenants per page — LOW ON PURPOSE, and the reason is arithmetic: this view
 * costs one indexed query per stage per tenant (below), so the page size is the
 * multiplier on the whole route's cost. Exactness was chosen over a bigger page:
 * the alternative (one ascending scan per stage across all tenants) is a single
 * query, but its window is filled by whichever tenant is busiest and every
 * tenant past the cut becomes `unknown` — a funnel that goes blank precisely as
 * the platform gets real traffic.
 */
const TENANTS_DEFAULT = 10;
const TENANTS_MAX = 25;

/** Tenants resolved concurrently. Bounds in-flight queries at CHUNK × stages. */
const TENANT_CHUNK = 4;

/**
 * Earliest rows pulled per stage before the P&C exclusion picks the first
 * survivor. Over-fetched for the same reason `/api/ops/tenants` over-fetches its
 * audit window: the exclusion runs after the database applied the limit, so a
 * window of 1 would date the stage from a row that must not be counted, or
 * report nothing at all.
 */
const EARLIEST_WINDOW = 25;

/** A facet is corroborated when independent logical sources agree (0004 noisy-OR). */
const CORROBORATION_MIN = 2;

/** Approved outreach rows examined per tenant, and ledger rows scanned for their timestamps. */
const APPROVAL_ROWS = 200;
const APPROVAL_LEDGER_SCAN = 1000;

/**
 * X11.4's `flow_stall` threshold. A named constant, and NOT exported: a Next
 * route module may only export its handlers and the framework's config fields.
 * It is echoed in the response as `stall_threshold_days` so the detector, the
 * page and anyone reading the JSON are all quoting one number.
 */
const STALL_DAYS = 7;

/** Deal tables that carry their own X8.2 `private` flag (0033). */
const PRIVATE_ROW_TABLES = ["fixtures", "cargo_orders", "negotiations", "evidence"] as const;

/** Cap on each P&C lookup. Saturating it is a refusal — see `loadDenylist`. */

const DAY_MS = 86_400_000;

type StageStatus = "reached" | "not_reached" | "unknown";

interface StageResult {
  stage: string;
  status: StageStatus;
  at: string | null;
  /** Where the timestamp came from, so a reader can check the claim. */
  source: string;
  /** True when the timestamp is a bound rather than the event time. */
  approximate: boolean;
  /** Why `unknown`, or what the timestamp actually means. Never null when it matters. */
  note: string | null;
}

/** X11.3.3's eight stages, in funnel order. The order IS the semantics of "first gap". */
const STAGE_ORDER = [
  "signed_up",
  "connected_inbox",
  "first_message_ingested",
  "first_corroborated_fact",
  "first_shortlist_run",
  "first_estimate",
  "first_outreach_approved",
  "first_fixture_detected",
] as const;

interface TenantRow {
  id: string;
  name: string | null;
  created_at: string;
}

export async function GET(req: NextRequest) {
  const auth = await authenticateOperator(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const db = auth.db;

  const p = req.nextUrl.searchParams;
  const tenantFilter = p.get("tenant_id");
  // Validated before it is logged and before it is queried: a non-uuid reaches
  // Postgres as a cast error echoed verbatim in a 500, and it would also put a
  // value in the `ops:view` entry describing a read nobody made.
  if (tenantFilter !== null && !UUID_RE.test(tenantFilter)) {
    return NextResponse.json({ error: "tenant_id must be a uuid" }, { status: 400 });
  }
  const limit = Math.min(Math.max(Math.floor(numberParam(p.get("limit"), TENANTS_DEFAULT)), 1), TENANTS_MAX);

  // THE LEDGER ENTRY GOES FIRST. Nothing is disclosed yet, so a failed append is
  // still answerable by disclosing nothing (X11.1; `logOpsView`'s own comment).
  const logged = await logOpsView(db, auth.operatorId, {
    view: "flows",
    tenantFilter,
    params: { limit },
  });
  if (!logged.ok) return NextResponse.json({ error: logged.error }, { status: logged.status });

  const now = Date.now();

  try {
    let tenantQuery = db
      .from("tenants")
      .select("id, name, created_at")
      .order("created_at", { ascending: true })
      .limit(limit);
    if (tenantFilter) tenantQuery = tenantQuery.eq("id", tenantFilter);
    const { data: tenantRows, error: tErr } = await tenantQuery;
    if (tErr) throw new Error(`tenants: ${tErr.message}`);
    const tenants = (tenantRows ?? []) as unknown as TenantRow[];
    const tenantIds = tenants.map((t) => t.id);

    if (tenantIds.length === 0) {
      // The SAME envelope as a populated response. A short-circuit that drops
      // the caveats is how "no tenants matched" starts reading as "the platform
      // is empty" — and a well-formed but wrong uuid lands in this branch too.
      return NextResponse.json({
        view: "flows",
        tenant_filter: tenantFilter,
        count: 0,
        stall_threshold_days: STALL_DAYS,
        stage_order: STAGE_ORDER,
        tenants: [],
        ...envelope(limit),
      });
    }

    const denylist = await loadDenylist(db, tenantIds);
    const approvals = await approvalTimestamps(db, denylist);

    /**
     * Tenants in chunks rather than one `Promise.all` over the page: seven
     * queries per tenant times a 25-tenant page is 175 in flight at once, which
     * is a self-inflicted connection spike on the one route an operator opens
     * when the platform is already unhappy.
     */
    const rows: unknown[] = [];
    for (let i = 0; i < tenants.length; i += TENANT_CHUNK) {
      const chunk = tenants.slice(i, i + TENANT_CHUNK);
      rows.push(...await Promise.all(chunk.map((t) => funnelFor(db, t, denylist, approvals, now))));
    }

    return NextResponse.json({
      view: "flows",
      tenant_filter: tenantFilter,
      count: rows.length,
      stall_threshold_days: STALL_DAYS,
      stage_order: STAGE_ORDER,
      tenants: rows,
      ...envelope(limit),
    });
  } catch (e) {
    // Upstream text never reaches the caller (constraint and table names ride
    // out on it). An operator loses nothing — they hold the server log.
    console.error(`[ops:flows] operator=${auth.operatorId} tenant_filter=${tenantFilter ?? "*"}`, e);
    return NextResponse.json(
      { error: "the activation funnel could not be loaded — it has been logged. This is a FAILURE, not a stalled funnel." },
      { status: 500 },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Stage derivation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The earliest row on `table` for this tenant that the P&C exclusion permits.
 *
 * Returns the DISTINCTION the whole view rests on: `ok` with a row (reached),
 * `ok` with none (genuinely not reached — the table answered), or `failed` (the
 * query errored, so nothing at all is known and the caller must not say "not
 * reached"). Supabase reports failures as VALUES, not throws, and `?? []` on one
 * of those is precisely how a database error becomes an activation stall on an
 * operator's screen.
 */
async function earliest(
  db: SupabaseClient,
  table: string,
  cols: string,
  tenantId: string,
  orderCol: string,
  refine?: { eq?: [string, string | number | boolean]; gte?: [string, number]; notNull?: string; limit?: number },
): Promise<{ ok: true; rows: Record<string, unknown>[] } | { ok: false; message: string }> {
  // Declarative rather than a callback: the callback form types as the wrong
  // half of the PostgREST builder union the moment a filter is applied before it,
  // and casting past that is how a `.limit()` gets silently dropped.
  let q = db.from(table).select(cols).eq("tenant_id", tenantId);
  if (refine?.eq) q = q.eq(refine.eq[0], refine.eq[1]);
  if (refine?.gte) q = q.gte(refine.gte[0], refine.gte[1]);
  if (refine?.notNull) q = q.not(refine.notNull, "is", null);
  const { data, error } = await q.order(orderCol, { ascending: true }).limit(refine?.limit ?? EARLIEST_WINDOW);
  if (error) return { ok: false, message: error.message };
  return { ok: true, rows: (data ?? []) as unknown as Record<string, unknown>[] };
}

/** Is this row (or a deal row it points at) inside the P&C denylist? */
function excluded(row: Record<string, unknown>, keys: string[], denylist: Set<string>): boolean {
  if (denylist.size === 0) return false;
  for (const k of keys) {
    const v = row[k];
    if (typeof v === "string" && denylist.has(v.toLowerCase())) return true;
  }
  return false;
}

/** Build one stage result from an `earliest` outcome. */
function stageFrom(
  stage: string,
  res: Awaited<ReturnType<typeof earliest>>,
  tsCol: string,
  source: string,
  opts: { denylist: Set<string>; idKeys: string[]; approximate?: boolean; note?: string },
): StageResult {
  if (!res.ok) {
    return {
      stage,
      status: "unknown",
      at: null,
      source,
      approximate: false,
      // The message is NOT included: upstream text carries schema detail, and
      // this string is rendered in a cockpit, not read from a server log.
      note: "the query for this stage failed, so nothing is known about it — this is NOT 'not reached'.",
    };
  }
  for (const row of res.rows) {
    if (excluded(row, opts.idKeys, opts.denylist)) continue;
    const at = row[tsCol];
    if (typeof at !== "string") continue;
    return { stage, status: "reached", at, source, approximate: opts.approximate ?? false, note: opts.note ?? null };
  }
  /**
   * No survivor in the window. Two ways to get here — the table is genuinely
   * empty for this tenant, or every one of the earliest rows was excluded — and
   * they are reported IDENTICALLY on purpose. Distinguishing them would tell an
   * operator that this desk has a P&C claim on its earliest activity, which is
   * the disclosure X11.1 forbids and which no count-of-withheld would make safer.
   */
  const windowFull = res.rows.length >= EARLIEST_WINDOW;
  return {
    stage,
    status: windowFull ? "unknown" : "not_reached",
    at: null,
    source,
    approximate: false,
    note: windowFull
      ? `the earliest ${EARLIEST_WINDOW} rows yielded no usable timestamp for this stage, so the window was ` +
        "too narrow to decide — not a finding about the desk."
      : null,
  };
}

async function funnelFor(
  db: SupabaseClient,
  tenant: TenantRow,
  denylist: Set<string>,
  approvals: ApprovalIndex,
  now: number,
) {
  const [inbox, message, facet, run, estimate, outreach, fixture] = await Promise.all([
    earliest(db, "channel_accounts", "id, connected_at", tenant.id, "connected_at"),
    earliest(db, "messages", "id, received_at", tenant.id, "received_at"),
    earliest(db, "evidence_facets", "id, computed_at, n_logical_sources", tenant.id, "computed_at",
      { gte: ["n_logical_sources", CORROBORATION_MIN] }),
    earliest(db, "matching_runs", "id, created_at, cargo_order_id", tenant.id, "created_at"),
    earliest(db, "estimates", "id, created_at, cargo_order_id", tenant.id, "created_at"),
    // No timestamp to order by — `outreach_log` has none for approval. Ordered
    // on the id purely for determinism; the WHEN comes from `approvals`.
    earliest(db, "outreach_log", "id, status, approved_by, cargo_order_id", tenant.id, "id",
      { notNull: "approved_by", limit: APPROVAL_ROWS }),
    // `private` filtered IN THE DATABASE where the column exists (0033), rather
    // than relying on the id denylist alone: a fixture flagged directly through
    // /api/market/private has no thread to be reached through.
    earliest(db, "fixtures", "id, heard_at, private, negotiation_id", tenant.id, "heard_at",
      { eq: ["private", false] }),
  ]);

  const stages: StageResult[] = [
    {
      // The tenant row is the sign-up. It is in hand — there is no query to fail
      // and no window to fall outside, so this stage is never `unknown`.
      stage: "signed_up",
      status: "reached",
      at: tenant.created_at,
      source: "tenants.created_at",
      approximate: false,
      note: null,
    },
    stageFrom("connected_inbox", inbox, "connected_at", "channel_accounts.connected_at", {
      denylist, idKeys: [],
      note: "the first channel account ever connected. It may since have gone `needs_reconnect` — that is " +
        "tab 1's column, and a reconnect incident does not un-reach this stage.",
    }),
    stageFrom("first_message_ingested", message, "received_at", "messages.received_at", {
      denylist, idKeys: [], approximate: true,
      note: "received_at is when the message was received IN THE WORLD, not when this platform ingested it — " +
        "the table has no ingest timestamp (0001 partitions on received_at; 0003 adds processed_at, which is " +
        "the extraction pass). A backfilled mailbox therefore dates this stage BEFORE the tenant signed up.",
    }),
    stageFrom("first_corroborated_fact", facet, "computed_at", "evidence_facets.computed_at", {
      denylist, idKeys: [], approximate: true,
      note: `corroborated = n_logical_sources >= ${CORROBORATION_MIN} after common-root dedup (0004). ` +
        "computed_at is an UPPER BOUND, not the moment of first corroboration: lib/pipeline/resolve.ts " +
        "upserts each facet on (tenant, fact_type, subject_key) and stamps computed_at every recompute, so " +
        "the value moves forward as the facet is refreshed.",
    }),
    stageFrom("first_shortlist_run", run, "created_at", "matching_runs.created_at", {
      denylist, idKeys: ["id", "cargo_order_id"],
    }),
    stageFrom("first_estimate", estimate, "created_at", "estimates.created_at", {
      denylist, idKeys: ["id", "cargo_order_id"],
    }),
    approvalStage(outreach, approvals, denylist),
    stageFrom("first_fixture_detected", fixture, "heard_at", "fixtures.heard_at", {
      denylist, idKeys: ["id", "negotiation_id"], approximate: true,
      note: "heard_at was added by 0033 with `default now()`, so every fixture that predates that migration " +
        "carries the migration's own timestamp. A cluster of desks reaching this stage at one instant is that " +
        "backfill, not a fixture wave. (fixed_on is the business date and can precede the platform knowing.)",
    }),
  ];

  return {
    id: tenant.id,
    name: tenant.name,
    created_at: tenant.created_at,
    stages,
    ...progress(stages, tenant.created_at, now),
  };
}

/**
 * `first_outreach_approved`, the stage the schema cannot date.
 *
 * `outreach_log` records WHO approved (`approved_by`, 0001's "the human gate,
 * recorded") and the status, but no `approved_at` — and `sent_at` is a later,
 * different event, so using it would silently redefine the stage. Reached-ness
 * is therefore read from the row and the timestamp is recovered from the
 * ledger's `outreach:approve` entries, which is exactly the sort of derivation
 * X11.3.3 means by "audit_log + ledger timestamps".
 *
 * When the ledger scan does not reach the approval, the stage is `reached` with
 * `at: null` — reached-but-undated, which is a third thing again and must not
 * collapse into either "not reached" or a made-up timestamp.
 */
function approvalStage(
  res: Awaited<ReturnType<typeof earliest>>,
  approvals: ApprovalIndex,
  denylist: Set<string>,
): StageResult {
  const source = "outreach_log.approved_by + audit_log(outreach:approve)";
  if (!res.ok) {
    return {
      stage: "first_outreach_approved",
      status: "unknown",
      at: null,
      source,
      approximate: false,
      note: "the query for this stage failed, so nothing is known about it — this is NOT 'not reached'.",
    };
  }
  const usable = res.rows.filter((r) => !excluded(r, ["id", "cargo_order_id"], denylist));
  if (usable.length === 0) {
    const windowFull = res.rows.length >= APPROVAL_ROWS;
    return {
      stage: "first_outreach_approved",
      status: windowFull ? "unknown" : "not_reached",
      at: null,
      source,
      approximate: false,
      note: windowFull
        ? `the ${APPROVAL_ROWS}-row window yielded no usable approval, so this stage was not decided — not a ` +
          "finding about the desk."
        : "no outreach_log row for this tenant carries an approver.",
    };
  }
  if (!approvals.ok) {
    return {
      stage: "first_outreach_approved",
      status: "reached",
      at: null,
      source,
      approximate: false,
      note: "REACHED BUT UNDATED: outreach_log has no approval timestamp column, and the ledger lookup that " +
        "would supply one failed. The stage happened; when it happened is not known.",
    };
  }
  let at: string | null = null;
  for (const r of usable) {
    const id = typeof r.id === "string" ? r.id : null;
    const t = id ? approvals.byOutreachId.get(id) : undefined;
    if (t && (at === null || t < at)) at = t;
  }
  return {
    stage: "first_outreach_approved",
    status: "reached",
    at,
    source,
    approximate: at !== null,
    note: at === null
      ? "REACHED BUT UNDATED: outreach_log carries no approval timestamp (only approved_by/status), and no " +
        `outreach:approve entry for these rows fell inside the ${APPROVAL_LEDGER_SCAN}-row ledger scan. The ` +
        "approval is real; the date is not recoverable from this schema."
      : "dated from the ledger's outreach:approve entry, not from outreach_log — that table has no approval " +
        `timestamp and therefore nothing to order on, so the approved rows examined are up to ${APPROVAL_ROWS} ` +
        `by id and the ledger scan reaches ${APPROVAL_LEDGER_SCAN} entries. This is the earliest KNOWN approval; ` +
        "an earlier one can exist outside either bound.",
  };
}

/** Furthest stage, first gap, and the stall — with the stall suppressed when the gap is unknown. */
function progress(stages: StageResult[], signedUpAt: string, now: number) {
  const furthestIdx = stages.reduce((acc, s, i) => (s.status === "reached" ? i : acc), -1);
  const gapIdx = stages.findIndex((s) => s.status !== "reached");

  if (gapIdx === -1) {
    return {
      furthest_stage: STAGE_ORDER[STAGE_ORDER.length - 1],
      stall: { status: "none" as const, stage: null, since: null, days: null, stalled: false, note: "all eight stages reached." },
    };
  }

  const gap = stages[gapIdx];
  const furthest = furthestIdx >= 0 ? stages[furthestIdx] : null;

  if (gap.status === "unknown") {
    /**
     * THE WHOLE POINT OF THE THIRD STATE. "Stuck at stage S" asserts S was not
     * reached; here it is not known whether it was. Emitting a day count anyway
     * would put a desk that is fine into X11.4's `flow_stall` queue, and — worse
     * — make the desks that ARE stalling indistinguishable from measurement gaps.
     */
    return {
      furthest_stage: furthest?.stage ?? null,
      stall: {
        status: "unknown" as const,
        stage: gap.stage,
        since: null,
        days: null,
        stalled: false,
        note: `the funnel is undecidable at ${gap.stage} (${gap.note ?? "unknown"}), so no stall is claimed. ` +
          "An unknown is a gap in measurement, never a churn signal.",
      },
    };
  }

  // The clock starts at the last stage we can date. `at` is null when a stage
  // was reached but could not be dated (see `approvalStage`), so walk back to
  // the most recent dated one and fall back to sign-up, which always has a date.
  const anchor = stages.slice(0, gapIdx).reverse().find((s) => s.status === "reached" && s.at !== null);
  const since = anchor?.at ?? signedUpAt;
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) {
    return {
      furthest_stage: furthest?.stage ?? null,
      stall: {
        status: "unknown" as const, stage: gap.stage, since: null, days: null, stalled: false,
        note: "the anchor timestamp for this stage could not be parsed, so the age of the stall is unknown.",
      },
    };
  }
  const days = Math.floor((now - sinceMs) / DAY_MS);
  return {
    furthest_stage: furthest?.stage ?? null,
    stall: {
      status: "stalled" as const,
      stage: gap.stage,
      since,
      days,
      stalled: days > STALL_DAYS,
      note: anchor
        ? `days since ${anchor.stage} (${anchor.source})` +
          (anchor.approximate ? " — that anchor is approximate, so this count inherits its error." : "")
        : "days since sign-up: no earlier stage carries a usable timestamp.",
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Ledger + exclusion inputs
// ─────────────────────────────────────────────────────────────────────────────

type ApprovalIndex = { ok: true; byOutreachId: Map<string, string> } | { ok: false };

/**
 * `outreach:approve` entries, indexed by the outreach id in their payload.
 *
 * The payload is `{outreach_id, user_id}` and carries NO tenant — so this cannot
 * be filtered per tenant in the database (and `audit_log.tenant_id` is NULL on
 * every row ever written, so that column is no help either). The join is done
 * here, against the ids each tenant's own approved rows report. One bounded scan
 * for the whole page rather than one per tenant.
 *
 * A failure returns `{ok:false}` rather than an empty index: an empty index
 * would date every approval as "unknown" and look exactly like a platform where
 * approvals are never logged.
 */
async function approvalTimestamps(db: SupabaseClient, denylist: Set<string>): Promise<ApprovalIndex> {
  const { data, error } = await db
    .from("audit_log")
    .select("actor, created_at, tool_call")
    .eq("actor", "outreach:approve")
    .order("created_at", { ascending: true })
    .limit(APPROVAL_LEDGER_SCAN);
  if (error) {
    console.error("[ops:flows] outreach:approve ledger scan failed", error.message);
    return { ok: false };
  }
  const byOutreachId = new Map<string, string>();
  for (const raw of (data ?? []) as unknown as { actor: string | null; created_at: string; tool_call: unknown }[]) {
    if (isPrivateDerivative(raw, denylist)) continue;
    const tc = raw.tool_call && typeof raw.tool_call === "object" ? (raw.tool_call as Record<string, unknown>) : {};
    const id = typeof tc.outreach_id === "string" ? tc.outreach_id : null;
    // Ascending scan, so the FIRST entry seen for an id is the earliest. A
    // re-approval after a status flip must not overwrite the original date.
    if (id && !byOutreachId.has(id)) byOutreachId.set(id, raw.created_at);
  }
  return { ok: true, byOutreachId };
}

/**
 * The P&C denylist (X11.1 + X8.2), joined in rather than assumed — `audit_log`
 * is in no cascade, and neither is any of the stage tables' history.
 *
 * SATURATING A CAP IS A REFUSAL, not a truncation. A `.limit()` that comes back
 * full means the denylist is short by an unknown number of ids, and a funnel
 * built on a short denylist is one that may date a stage from a flagged deal.
 * That is a confidentiality failure, so unlike a failed STAGE query — which
 * degrades to `unknown` and leaves the rest of the funnel useful — this one
 * fails the whole request.
 */
async function loadDenylist(db: SupabaseClient, tenantIds: string[]): Promise<Set<string>> {
  // Keyset, not offset: `.order()` fixes the sort, not the offset, so a row
  // flagged private DURING the walk shifts every later row right by one and the
  // walk skips exactly one — a silent hole in a confidentiality filter.
  const scoped = (table: string, cols: string) =>
    (after: string | null, limit: number) => {
      let q = db.from(table).select(cols).in("tenant_id", tenantIds).eq("private", true)
        .order("id").limit(limit);
      if (after) q = q.gt("id", after);
      return q;
    };

  /*
   * PAGED. The saturation guard this replaced sat at 2 000 against a query
   * PostgREST truncates at `db-max-rows` (1 000 by default), so it could never
   * fire — the denylist silently came back short while the envelope reported
   * that the exclusion had held. `fetchAllPrivate` throws on a failed page, so
   * a partial read still refuses rather than filtering with a short list.
   */
  const threads = await fetchAllPrivate<{ id: string; linked_refs?: unknown }>(
    "chat_threads", scoped("chat_threads", "id, linked_refs") as never,
  );
  const rowSets: { id: string }[][] = await Promise.all(
    PRIVATE_ROW_TABLES.map((t) => fetchAllPrivate<{ id: string }>(t, scoped(t, "id") as never)),
  );
  return privateDenylist(threads, rowSets.flatMap((rows) => rows.map((x) => x.id)));
}

/**
 * The envelope. UNCONDITIONAL — every field on every response, including the
 * empty one. No count of excluded rows appears anywhere and this text is
 * identical whether or not anything was excluded: a per-tenant "2 rows withheld"
 * would disclose that the desk has claimed P&C on a live deal, which is
 * commercially meaningful on its own (the rule `/api/ops/tenants` sets).
 */
function envelope(limit: number) {
  return {
    redaction:
      "X11.1: metadata and timestamps only. No message bodies, no evidence payloads, no audit_log.tool_call. " +
      "Every stage is a DATE, never the thing that happened — the row that dates a stage is never returned. " +
      "Content drill-down is a separate action requiring a non-empty reason (ops:content_access), not served here.",
    private_exclusion:
      "Rows belonging to P&C-flagged threads (X8.2) and their derivatives are skipped when dating a stage, and " +
      "no count of skipped rows is reported — a count would itself disclose the claim. This notice is " +
      "unconditional: its presence says nothing about whether anything was excluded. NOT FILTERABLE, and said " +
      "plainly rather than implied: messages and evidence_facets carry no `private` flag and no link back to a " +
      "thread, so first_message_ingested and first_corroborated_fact are dated from unfiltered rows. Both are " +
      "tenant-level aggregates (a facet requires >= " + CORROBORATION_MIN + " independent logical sources), so " +
      "no single deal is identified by either date — but the exclusion is not claimed where it does not hold.",
    status_semantics:
      "reached / not_reached / unknown are three answers, not two. not_reached = the table was read and holds " +
      "no qualifying row (a real churn signal). unknown = the derivation could not be made — a failed query, " +
      "or a stage the schema cannot date — and is NEVER a churn signal. `stall` is reported as status " +
      "'unknown' whenever the first gap is an unknown, because 'stuck at S' asserts S was not reached.",
    undated_stage:
      "first_outreach_approved can be `reached` with `at: null`. outreach_log records approved_by and status " +
      "but has no approval timestamp column (sent_at is the later send), so the date is recovered best-effort " +
      `from the ledger's outreach:approve entries within a ${APPROVAL_LEDGER_SCAN}-row scan. Undated is not ` +
      "undone: treat a null `at` as 'when is unknown', never as 'it did not happen'.",
    approximate_dates:
      "Stages flagged `approximate: true` are bounds, not event times, and each one says why in its own note: " +
      "messages.received_at is world time not ingest time; evidence_facets.computed_at moves forward on every " +
      "recompute (upsert); fixtures.heard_at was backfilled to migration 0033's clock for every pre-existing " +
      "row. A `days` count anchored on an approximate stage inherits that error and says so.",
    page:
      `At most ${limit} tenants (max ${TENANTS_MAX}), oldest first, because this view costs one indexed query ` +
      "per stage per tenant. It is a page, not the platform: a tenant absent from this response was not " +
      "examined, which is not the same as having no funnel. Pass ?tenant_id= for one desk exactly.",
    provenance:
      "X11.6: derived entirely from ledger tables — tenants, channel_accounts, messages, evidence_facets, " +
      "matching_runs, estimates, outreach_log + audit_log, fixtures. No client-side analytics, no trackers, " +
      "and nothing here feeds back into models or matching.",
  };
}
