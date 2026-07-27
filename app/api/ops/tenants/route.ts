import { NextRequest, NextResponse } from "next/server";
import {
  authenticateOperator,
  fetchAllPrivate,
  logOpsView,
  privateDenylist,
  isPrivateDerivative,
  redactAuditRow,
  type OpsAuditEntry, mapLimit} from "@/lib/ops/auth";
import { numberParam } from "@/lib/http-query";
import { marketAccess } from "@/lib/market/participation";

/** In-flight `marketAccess` reads. Two queries each, so this is ~2× statements. */
const PARTICIPATION_CONCURRENCY = 8;
import { MARKET_TERMS_VERSION } from "@/lib/market/terms";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/ops/tenants — cockpit tab 1 (Market-Execution-SOW X11.3.1), and the
 * reference implementation of the X11.1 rules for every `/api/ops/*` route that
 * follows it.
 *
 * Three things it demonstrates, in order:
 *   1. `authenticateOperator` first, and nothing else is constructed until it
 *      returns ok — the service-role client only exists inside that branch.
 *   2. `logOpsView` BEFORE the first data query, and a refusal if it fails.
 *      X11.1: "operator access is not exempt from the ledger."
 *   3. Metadata and actions only. No message body, no evidence payload, no
 *      `audit_log.tool_call`, and nothing derived from a P&C-flagged thread.
 *
 * WHAT IT DOES NOT DO: drill into content. X11.1 puts that behind a second,
 * explicit action logging `ops:content_access` with a required non-empty reason.
 * That action is not implemented here, and the absence is the point — a read
 * route that can be talked into returning a message body is not a redaction rule.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Tenants per page. Bounded because each one costs a participation resolution (below). */
const TENANTS_DEFAULT = 25;
const TENANTS_MAX = 100;

/** Redacted actions surfaced per tenant. X11.3.1's "last N actions inline". */
const ACTIONS_PER_TENANT = 20;

/**
 * Ledger rows pulled before the P&C exclusion runs.
 *
 * Over-fetch on purpose: the exclusion removes rows AFTER the database has
 * applied the limit, so a window sized at exactly `ACTIONS_PER_TENANT` would
 * return fewer than asked for whenever a desk had been active on a flagged
 * thread — and a shorter list is indistinguishable from a quieter desk.
 */
const AUDIT_SCAN = 500;

/** Deal tables that carry their own X8.2 `private` flag (0033). */
const PRIVATE_ROW_TABLES = ["fixtures", "cargo_orders", "negotiations", "evidence"] as const;

interface TenantRow {
  id: string;
  name: string | null;
  created_at: string;
  market_terms_accepted_at: string | null;
  market_terms_version: string | null;
}

export async function GET(req: NextRequest) {
  const auth = await authenticateOperator(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const db = auth.db;

  const p = req.nextUrl.searchParams;
  const tenantFilter = p.get("tenant_id");
  // Validated before it is logged and before it is queried. A non-uuid reaches
  // Postgres as a cast error returned verbatim in a 500 — the leak /api/admin's
  // catch block exists to stop — and it would also put a junk value in the
  // `ops:view` entry, which is meant to record the read that actually happened.
  if (tenantFilter !== null && !UUID_RE.test(tenantFilter)) {
    return NextResponse.json({ error: "tenant_id must be a uuid" }, { status: 400 });
  }
  const limit = Math.min(Math.max(Math.floor(numberParam(p.get("limit"), TENANTS_DEFAULT)), 1), TENANTS_MAX);

  /**
   * THE LEDGER ENTRY GOES FIRST.
   *
   * Not after the query and not alongside the response. Nothing has been
   * disclosed at this point, so a failed append can still be answered by not
   * disclosing anything — see `logOpsView` for why this route inverts the
   * `/api/admin` ordering rather than copying it.
   */
  const logged = await logOpsView(db, auth.operatorId, {
    view: "tenants",
    tenantFilter,
    params: { limit },
  });
  if (!logged.ok) return NextResponse.json({ error: logged.error }, { status: logged.status });

  try {
    let tenantQuery = db
      .from("tenants")
      .select("id, name, created_at, market_terms_accepted_at, market_terms_version")
      .order("created_at", { ascending: true })
      .limit(limit);
    if (tenantFilter) tenantQuery = tenantQuery.eq("id", tenantFilter);
    const { data: tenantRows, error: tErr } = await tenantQuery;
    if (tErr) throw new Error(tErr.message);
    const tenants = (tenantRows ?? []) as TenantRow[];
    const tenantIds = tenants.map((t) => t.id);

    if (tenantIds.length === 0) {
      // The SAME envelope as a populated response. A short-circuit that drops
      // the caveats is how "no tenants matched" starts reading as "the platform
      // is empty" — and this branch is also what a mistyped (but well-formed)
      // tenant uuid lands in.
      return NextResponse.json({
        view: "tenants", tenant_filter: tenantFilter, count: 0, tenants: [],
        ...envelope(tenantFilter === null),
      });
    }

    const [desksRes, usersRes, accountsRes] = await Promise.all([
      db.from("desks").select("id, tenant_id, name, created_at").in("tenant_id", tenantIds),
      db.from("users").select("id, tenant_id, desk_id, role, created_at").in("tenant_id", tenantIds),
      // `provider_account_id` and `identity` are deliberately NOT selected.
      // The first is a live handle into the desk's mailbox at Unipile; the
      // second is `{emails, handles}` — the desk's own addresses. Both are
      // content-adjacent, and X11.1 grants the cockpit status, not reach.
      db.from("channel_accounts").select("id, tenant_id, provider, channel, status, connected_at").in("tenant_id", tenantIds),
    ]);
    for (const r of [desksRes, usersRes, accountsRes]) {
      if (r.error) throw new Error(r.error.message);
    }

    /*
     * PAGED. This query carried NO `.limit()` at all, so it was truncated purely
     * by PostgREST's `db-max-rows` with nothing checking — and its two siblings
     * in this file had a 2 000 cap with an error check but no saturation
     * refusal. Same confidentiality rule, three routes, three strengths.
     *
     * The scope makes it reachable rather than theoretical: `.in("tenant_id", …)`
     * spans a page of up to 100 tenants, so the ceiling is flagged threads
     * PLATFORM-WIDE, not per desk. Past it, a flagged thread's id is missing
     * from the denylist and its audit entry surfaces in `recent_actions` — and
     * its timestamp feeds `users[].last_seen_at`, which is exactly the
     * "this broker was active at 03:12" metadata this file says it prevents.
     */
    const privateThreads = await fetchAllPrivate<{ id: string; tenant_id: string; linked_refs?: unknown }>(
      "chat_threads",
      (after, limit) => {
        let q = db.from("chat_threads").select("id, tenant_id, linked_refs")
          .in("tenant_id", tenantIds).eq("private", true).order("id").limit(limit);
        if (after) q = q.gt("id", after);
        return q as never;
      },
    );

    /**
     * THE EXCLUSION IS JOINED IN, NOT ASSUMED.
     *
     * `PATCH /api/chat/threads` cascades `private` to `evidence`, `fixtures` and
     * `negotiations` — the three rows the release worker reads. `audit_log` is
     * in neither that cascade nor any other, so a P&C-flagged thread's activity
     * is fully visible as metadata to anything that reads the ledger and stops
     * there. HANDOFF flags this as the hole in X11.1 worth closing early; this
     * is where it closes.
     *
     * Both directions are collected, because they are written by different
     * routes and neither implies the other: a thread flagged through the chat
     * hatch (whose cascade may have partially failed), and a row flagged
     * directly through `/api/market/private` with no thread at all.
     */
    // A FAILED EXCLUSION QUERY IS NOT AN EMPTY EXCLUSION, and neither is a
    // TRUNCATED one — `fetchAllPrivate` throws on the first, pages past the
    // second, and refuses only when it can no longer promise completeness.
    const flaggedSets: { id: string }[][] = await Promise.all(
      PRIVATE_ROW_TABLES.map((table) =>
        fetchAllPrivate<{ id: string }>(table, (after, limit) => {
          let q = db.from(table).select("id").in("tenant_id", tenantIds).eq("private", true)
            .order("id").limit(limit);
          if (after) q = q.gt("id", after);
          return q as never;
        }),
      ),
    );
    const flaggedIds = flaggedSets.flatMap((rows) => rows.map((x) => x.id));
    const denylist = privateDenylist(privateThreads, flaggedIds);

    /**
     * Activity window. With a tenant filter the window is that tenant's own
     * ledger slice; without one it is the platform's most recent rows, so a
     * quiet desk can show nothing simply because a busy one filled the window.
     * The envelope says so — an empty list that the reader believes is complete
     * is the failure this codebase keeps naming.
     *
     * `tool_call->>tenant_id` and not the `tenant_id` COLUMN: `appendAuditLog`
     * inserts only `actor` and `tool_call`, so the column is NULL on every row
     * ever written. Filtering on it would return nothing, forever, and read as a
     * platform with no activity.
     */
    let auditQuery = db
      .from("audit_log")
      .select("actor, created_at, tool_call")
      .order("created_at", { ascending: false })
      .limit(AUDIT_SCAN);
    if (tenantFilter) auditQuery = auditQuery.eq("tool_call->>tenant_id", tenantFilter);
    const { data: auditRows, error: aErr } = await auditQuery;
    if (aErr) throw new Error(aErr.message);

    const perTenantActions = new Map<string, OpsAuditEntry[]>();
    for (const raw of (auditRows ?? []) as { actor: string | null; created_at: string; tool_call: unknown }[]) {
      // Exclusion BEFORE anything is derived from the row — including the
      // per-user last-seen below. A timestamp computed from a withheld entry is
      // still that entry leaking: "this broker was active at 03:12" is exactly
      // the metadata a P&C clause covers.
      if (isPrivateDerivative(raw, denylist)) continue;
      const tc = raw.tool_call && typeof raw.tool_call === "object" ? (raw.tool_call as Record<string, unknown>) : {};
      const tid = typeof tc.tenant_id === "string" ? tc.tenant_id : null;
      if (!tid || !tenantIds.includes(tid)) continue;
      const bucket = perTenantActions.get(tid) ?? [];
      if (bucket.length < ACTIONS_PER_TENANT) bucket.push(redactAuditRow(raw));
      perTenantActions.set(tid, bucket);
    }

    const byTenant = <T extends { tenant_id: string }>(rows: unknown): Map<string, T[]> => {
      const m = new Map<string, T[]>();
      for (const r of (rows ?? []) as T[]) m.set(r.tenant_id, [...(m.get(r.tenant_id) ?? []), r]);
      return m;
    };
    const desks = byTenant<{ id: string; tenant_id: string; name: string; created_at: string }>(desksRes.data);
    const users = byTenant<{ id: string; tenant_id: string; desk_id: string | null; role: string; created_at: string }>(usersRes.data);
    const accounts = byTenant<{ id: string; tenant_id: string; provider: string; channel: string; status: string; connected_at: string }>(accountsRes.data);

    /**
     * Participation comes from `marketAccess()`, the ONE definition of the X1.7 +
     * X8.1 gate, and is not re-derived here from the columns already in hand.
     * That would be cheaper by two queries per tenant and it would be the exact
     * mistake `lib/market/participation.ts` was written to end: two copies of an
     * access rule drift, and the copy that drifts here would tell an operator a
     * locked-out desk is fine — while the desk sits looking at an empty market.
     * The page limit is what keeps the cost bounded.
     */
    // Bounded: `marketAccess` is two queries per tenant, and a full page is 100
    // tenants — 200 simultaneous statements from a single ops request, which is
    // enough to starve the pool the tenant-facing app is using. The page limit
    // bounds the work done, not the work done AT ONCE.
    const participation = new Map(
      await mapLimit(tenantIds, PARTICIPATION_CONCURRENCY, async (id) => [id, await marketAccess(db, id)] as const),
    );

    const body = tenants.map((t) => ({
      id: t.id,
      name: t.name,
      created_at: t.created_at,
      participation: {
        ...participation.get(t.id),
        terms_accepted_at: t.market_terms_accepted_at,
        // The version they signed AND the version in force. One without the
        // other cannot answer "is this desk locked out by a terms bump", which
        // is the only question this tile is on the screen to answer.
        terms_version_accepted: t.market_terms_version,
        terms_version_current: MARKET_TERMS_VERSION,
      },
      desks: (desks.get(t.id) ?? []).map(({ id, name, created_at }) => ({ id, name, created_at })),
      users: (users.get(t.id) ?? []).map((u) => {
        const acted = (perTenantActions.get(t.id) ?? []).filter((a) => a.by === u.id);
        return {
          id: u.id,
          desk_id: u.desk_id,
          role: u.role,
          created_at: u.created_at,
          // Best effort, and labelled as such in the envelope: only a handful of
          // routes record the human in `tool_call.actor`, so a null here means
          // "no attributed action in the window", NEVER "this user is idle".
          last_seen_at: acted[0]?.at ?? null,
          last_action: acted[0]?.action ?? null,
        };
      }),
      channel_accounts: (accounts.get(t.id) ?? []).map((c) => ({
        id: c.id,
        provider: c.provider,
        channel: c.channel,
        status: c.status,
        connected_at: c.connected_at,
        // X11.3.1 in one boolean: `needs_reconnect` is an operator-visible
        // incident, not just a desk problem — a dead inbox stops the whole
        // pipeline for that tenant and the desk usually notices last.
        needs_reconnect: c.status === "needs_reconnect",
      })),
      recent_actions: perTenantActions.get(t.id) ?? [],
    }));

    return NextResponse.json({
      view: "tenants",
      tenant_filter: tenantFilter,
      count: body.length,
      tenants: body,
      ...envelope(tenantFilter === null),
    });
  } catch (e) {
    // Upstream text never reaches the caller, for the reason /api/admin records:
    // constraint and table names ride out on it. An operator loses nothing —
    // they are the person with the server log.
    console.error(`[ops:tenants] operator=${auth.operatorId} tenant_filter=${tenantFilter ?? "*"}`, e);
    return NextResponse.json({ error: "the ops view could not be loaded — it has been logged" }, { status: 500 });
  }
}

/**
 * The envelope. UNCONDITIONAL, every field of it, whatever the data looked like.
 *
 * Note especially that no count of excluded entries is reported anywhere, and
 * that this text ships identically when nothing was excluded. A per-tenant
 * "3 entries withheld" would be a redacted appearance of exactly the thing X11.1
 * says must not appear at all: it tells the operator that this desk is under a
 * P&C clause on a live deal, which is commercially meaningful on its own. The
 * static notice is what keeps the omission from reading as quiet without
 * carrying the signal.
 */
function envelope(platformWideWindow: boolean) {
  return {
    redaction:
      "X11.1: metadata and actions only. No message bodies, no extracted evidence payloads, and no " +
      "audit_log.tool_call — the payload carries broker emails, free-text reasons and derived " +
      "commercial values. Content drill-down is a separate action requiring a non-empty reason " +
      "(ops:content_access) and is not served by this route.",
    private_exclusion:
      "Activity linked to P&C-flagged threads (X8.2) and their derivative rows is omitted entirely, " +
      "and no count of omitted entries is reported — a count would itself disclose that the desk has " +
      "claimed P&C. This notice is unconditional: its presence says nothing about whether anything " +
      "was excluded.",
    activity_window: platformWideWindow
      ? `recent_actions is drawn from the last ${AUDIT_SCAN} ledger rows PLATFORM-WIDE, so a quiet ` +
        "tenant may show none simply because a busy one filled the window. Pass ?tenant_id= for that " +
        "tenant's own slice."
      : `recent_actions is drawn from the last ${AUDIT_SCAN} ledger rows for this tenant.`,
    attribution_caveat:
      "last_seen_at / last_action / recent_actions.by are BEST EFFORT. audit_log.actor holds the " +
      "ACTION name (appendAuditLog's second parameter), and only a handful of routes record the human " +
      "in tool_call.actor — so null means 'no attributed action in the window', never 'idle'. " +
      "X11.3's per-user last-seen needs a real actor column before it can be trusted.",
  };
}
