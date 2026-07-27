import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  authenticateOperator,
  fetchAllPrivate,
  logOpsView,
  privateDenylist,
  projectLedger,
  auditTenantFilter,
} from "@/lib/ops/auth";
import { numberParam } from "@/lib/http-query";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/ops/activity — cockpit tab 2 (Market-Execution-SOW X11.3.2), the
 * audit-log reader. `/api/ops/tenants` is the reference implementation of the
 * X11.1 rules and this route follows it: authenticate, log the read BEFORE the
 * first data query, metadata and actions only, nothing from a P&C-flagged
 * thread.
 *
 * X11.3.2 calls this "the view the chain exists for", so it also runs
 * `audit_log_verify()` and reports the answer as a THIRD state alongside
 * green/red: `unverifiable`. The verifier is defined in migration 0007, which
 * HANDOFF records as written-but-not-applied — and 0007 also carries the
 * `audit_log_chain` trigger, so wherever it has not been applied the rows carry
 * NULL hashes and there is no chain to verify at all. A cockpit that renders
 * that as a green tick would be asserting an integrity property nobody has
 * checked; one that renders it as an empty panel would hide the finding. It is
 * a finding, and it is reported as one.
 *
 * TWO DEFECTS IN THE LEDGER SHAPE THIS ROUTE, and neither is papered over —
 * both travel with the data, in the envelope, on every response:
 *
 *   1. `audit_log.tenant_id` IS NULL ON EVERY ROW EVER WRITTEN. `lib/audit.ts`
 *      is the only writer and it inserts `{actor, tool_call}` — the column is
 *      never populated. Filtering on it returns nothing, forever, which would
 *      render as a platform where nobody has done anything. So the tenant
 *      filter is `tool_call->>tenant_id`, and even that only reaches the ~26 of
 *      50 call sites that put a tenant in their payload: a tenant-filtered
 *      timeline is a SUBSET, and `attribution.without_tenant` on an unfiltered
 *      one is the size of what a filter would have dropped.
 *   2. `actor` HOLDS THE ACTION, NOT THE HUMAN. Every call site passes an
 *      action string ("admin:invite", "worker:extract") as `appendAuditLog`'s
 *      `actor` parameter. The human, where recorded at all, is `tool_call.actor`
 *      — four call sites. So `?user_id=` is best-effort by construction and an
 *      empty result under it means "no attributed action", never "this user did
 *      nothing".
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Action names are `namespace:verb` over a small charset (`market:private_flag`,
 * `worker:extract`, `ops:view`). Validated rather than escaped: an unvalidated
 * value reaches Postgres inside a LIKE pattern and a malformed one comes back as
 * a cast error quoted verbatim in a 500 — the leak `/api/admin`'s catch block
 * exists to stop.
 */
const ACTION_PREFIX_RE = /^[a-z][a-z0-9_.:-]{0,63}$/i;

const ENTRIES_DEFAULT = 100;
const ENTRIES_MAX = 500;

/**
 * Rows pulled per requested entry, because the P&C exclusion runs AFTER the
 * database has applied the limit. Same reasoning as `/api/ops/tenants`'
 * `AUDIT_SCAN`: a window sized at exactly the page size returns short whenever a
 * desk has been active on a flagged thread, and a short page is
 * indistinguishable from a quiet platform.
 */
const SCAN_HEADROOM = 2;
/** Hard ceiling on the scan. Also at-or-below PostgREST's default `max-rows`. */
const SCAN_MAX = 1000;

/** Deal tables that carry their own X8.2 `private` flag (0033). */
const PRIVATE_ROW_TABLES = ["fixtures", "cargo_orders", "negotiations", "evidence"] as const;

/**
 * Cap on each P&C lookup. Saturating it is a REFUSAL, not a truncation — see
 * `loadDenylist`.
 */

type ChainStatus = "intact" | "broken" | "unverifiable";

interface ChainReport {
  status: ChainStatus;
  /** When THIS request ran the verifier. X11.3.2's "last verified" is now, inline. */
  checked_at: string;
  scope: string;
  first_problem: { id: number | null; at: string | null; problem: string } | null;
  note: string;
}

interface AuditRow {
  actor: string | null;
  created_at: string;
  tool_call: unknown;
}

export async function GET(req: NextRequest) {
  const auth = await authenticateOperator(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const db = auth.db;

  const p = req.nextUrl.searchParams;

  // Every filter is validated BEFORE it is logged and before it is queried: the
  // `ops:view` entry is meant to record the read that actually happened, and a
  // junk value in it describes a read nobody performed.
  const tenantFilter = p.get("tenant_id");
  if (tenantFilter !== null && !UUID_RE.test(tenantFilter)) {
    return NextResponse.json({ error: "tenant_id must be a uuid" }, { status: 400 });
  }
  const userFilter = p.get("user_id");
  if (userFilter !== null && !UUID_RE.test(userFilter)) {
    return NextResponse.json({ error: "user_id must be a uuid (auth.users.id)" }, { status: 400 });
  }
  const actionPrefix = p.get("action_prefix");
  if (actionPrefix !== null && !ACTION_PREFIX_RE.test(actionPrefix)) {
    return NextResponse.json(
      { error: "action_prefix must match [A-Za-z][A-Za-z0-9_.:-]{0,63}, e.g. `matching:`" },
      { status: 400 },
    );
  }

  const since = normalizeTime(p.get("since"));
  if (since === "invalid") return NextResponse.json({ error: "since must be an ISO 8601 timestamp" }, { status: 400 });
  const until = normalizeTime(p.get("until"));
  if (until === "invalid") return NextResponse.json({ error: "until must be an ISO 8601 timestamp" }, { status: 400 });
  if (since && until && since > until) {
    // An inverted range is always empty, and an empty timeline is the one thing
    // this route must never hand back without an explanation.
    return NextResponse.json({ error: "since is after until — that range is empty by construction" }, { status: 400 });
  }

  const limit = Math.min(Math.max(Math.floor(numberParam(p.get("limit"), ENTRIES_DEFAULT)), 1), ENTRIES_MAX);
  const scan = Math.min(limit * SCAN_HEADROOM, SCAN_MAX);

  // THE LEDGER ENTRY GOES FIRST — before the verifier, before the denylist,
  // before the timeline. Nothing has been disclosed yet, so a failed append can
  // still be answered by disclosing nothing (X11.1, and `logOpsView`'s comment).
  const logged = await logOpsView(db, auth.operatorId, {
    view: "activity",
    tenantFilter,
    params: { user_id: userFilter, action_prefix: actionPrefix, since, until, limit },
  });
  if (!logged.ok) return NextResponse.json({ error: logged.error }, { status: logged.status });

  try {
    // The verifier runs first among the data queries because it is the one
    // answer that stays useful when the rest fails: "the chain is intact" is
    // still true of a database whose audit_log page query timed out.
    const chain = await verifyChain(db, since);

    const denylist = await loadDenylist(db, tenantFilter);

    let q = db
      .from("audit_log")
      .select("actor, created_at, tool_call")
      .order("created_at", { ascending: false })
      .limit(scan);
    /**
     * `tool_call->>tenant_id`, NOT the `tenant_id` COLUMN. Defect 1 above: the
     * column is NULL on every row, so the obvious filter is a filter that
     * matches nothing on a healthy platform.
     */
    if (tenantFilter) {
      // BOTH the column and the payload — see `auditTenantFilter`. The column
      // is correct for new rows and NULL for every historical one; the payload
      // is populated only by the call sites that bother. A refusal on an
      // unparseable id, never a silently unscoped read.
      const pred = auditTenantFilter(tenantFilter);
      if (!pred) return NextResponse.json({ error: "tenant_id must be a uuid" }, { status: 400 });
      q = q.or(pred);
    }
    /**
     * `tool_call->>actor` for the human, for defect 2. The `actor` COLUMN would
     * match an action name, so `?user_id=<uuid>` against it returns empty for
     * every uuid that has ever existed — a per-user filter that cannot ever be
     * true, silently.
     */
    if (userFilter) q = q.eq("tool_call->>actor", userFilter);
    /**
     * `_` is a single-character wildcard in LIKE and real action names contain
     * it (`market:private_flag`), so it is left unescaped: escaping it would
     * turn the natural filter into a no-match, and the failure direction of not
     * escaping is a slightly WIDER match over a namespace this route already
     * serves in full. Wider is recoverable; a silent no-match is the defect
     * class this whole file is written around.
     */
    if (actionPrefix) q = q.like("actor", `${actionPrefix}%`);
    if (since) q = q.gte("created_at", since);
    if (until) q = q.lte("created_at", until);

    const { data, error } = await q;
    // NO `?? []`. A failed read that falls through as an empty array renders as
    // "this desk has done nothing", which is the sentence an operator acts on.
    // Silence and failure are different and only one of them is news.
    if (error) throw new Error(`audit_log read: ${error.message}`);
    const rows = (data ?? []) as AuditRow[];
    const saturated = rows.length >= scan;

    // Exclude → redact → count, in `lib/ops/auth.ts` so it can be tested by
    // CALLING it. Inlined here, the exclusion could be switched off entirely
    // (`if (false && isPrivateDerivative(…))`) with the whole suite green,
    // because the only guard was a grep for the identifier.
    const { entries: kept, matched, withTenant, withActor } = projectLedger(rows, denylist, limit);

    return NextResponse.json({
      view: "activity",
      filters: {
        tenant_id: tenantFilter,
        user_id: userFilter,
        action_prefix: actionPrefix,
        since,
        until,
        limit,
      },
      count: kept.length,
      entries: kept,
      chain,
      /**
       * Attribution coverage, EVERY FIGURE COUNTED AFTER THE EXCLUSION.
       *
       * Deliberately no pre-exclusion total: `scanned − matched` would be an
       * exact count of withheld entries, which is the disclosure the unconditional
       * notice below exists to prevent, reconstructed by subtraction.
       *
       * What it is here for is defect 1, measured rather than asserted:
       * `without_tenant` is how many entries in this window carry no tenant in
       * their payload, i.e. how many a tenant filter drops for want of
       * attribution rather than for want of activity.
       */
      /*
       * ⚠️ WITHHELD ON A SATURATED READ, and this is not caution — it closes an
       * exact arithmetic channel.
       *
       * The comment above refuses a pre-exclusion total because
       * `scanned − matched` counts the withheld entries exactly. But when the
       * scan SATURATES, `rows.length` IS `scan` by definition, and `scan` is
       * published in the envelope — so `scan − matched` reconstructs precisely
       * the number the refusal was protecting, from two fields we volunteered.
       *
       * Nor is it enough to drop `matched` alone: `with_tenant + without_tenant`
       * sums back to it. The whole object goes, or none of it does.
       *
       * Unsaturated, there is no channel: `rows.length` is some unknown value
       * below `scan`, so the difference is not computable.
       */
      attribution: saturated ? null : {
        matched,
        shown: kept.length,
        with_tenant: withTenant,
        without_tenant: matched - withTenant,
        with_actor: withActor,
      },
      attribution_withheld: saturated
        ? "This read hit the scan ceiling, so attribution coverage is withheld: with the ceiling known, " +
          "subtracting a post-exclusion total from it would count the entries a desk marked private, exactly. " +
          "Narrow the window or the filter for a read that reports coverage."
        : null,
      truncated: saturated,
      ...envelope({ scan, limit, saturated, tenantFiltered: tenantFilter !== null }),
    });
  } catch (e) {
    // Upstream text never reaches the caller — constraint and table names ride
    // out on it. The operator is the person with the server log.
    console.error(
      `[ops:activity] operator=${auth.operatorId} tenant_filter=${tenantFilter ?? "*"} prefix=${actionPrefix ?? "*"}`,
      e,
    );
    return NextResponse.json(
      { error: "the activity timeline could not be loaded — it has been logged. This is a FAILURE, not an empty ledger." },
      { status: 500 },
    );
  }
}

/** ISO timestamp, `null` when absent/blank, the literal `"invalid"` when unparseable. */
function normalizeTime(raw: string | null): string | null | "invalid" {
  if (raw === null) return null;
  const t = raw.trim();
  if (t === "") return null; // `?since=` is an empty form field, not a filter (see lib/http-query)
  const ms = Date.parse(t);
  if (!Number.isFinite(ms)) return "invalid";
  // Normalised so the value LOGGED, the value QUERIED and the value ECHOED are
  // one value. Three spellings of the same instant in three places is how an
  // audit entry stops describing the read it was written for.
  return new Date(ms).toISOString();
}

/** The tenant a ledger row claims, from the payload — never from the NULL column. */
function tenantOf(row: { tool_call?: unknown }): string | null {
  const tc = row.tool_call && typeof row.tool_call === "object" ? (row.tool_call as Record<string, unknown>) : {};
  return typeof tc.tenant_id === "string" && tc.tenant_id ? tc.tenant_id : null;
}

/**
 * `audit_log_verify()` — X11.3.2's green/red, plus the third state the tab
 * cannot do without.
 *
 * The verifier RESOLVES with an error value rather than throwing (supabase-js's
 * recurring trap here), and one specific error is the interesting one: PGRST202
 * / "could not find the function" means 0007 was never applied to this database.
 * That is not a broken chain, it is an ABSENT one — the same migration carries
 * the `audit_log_chain` trigger, so every row was inserted with a NULL hash.
 * Reporting it as `broken` would send an operator hunting for tampering;
 * reporting it as `intact` would be a lie; reporting nothing would leave the
 * panel blank, and a blank integrity panel reads as fine.
 */
async function verifyChain(db: SupabaseClient, since: string | null): Promise<ChainReport> {
  const checked_at = new Date().toISOString();
  const scope = since
    ? `rows from ${since} onward — a windowed verify CANNOT see a deletion at the window boundary: ` +
      "audit_log_verify skips the prev_hash check on the first row it sees. Drop ?since= for the full chain."
    : "the full chain";
  try {
    const res = (await db.rpc("audit_log_verify", since ? { p_from: since } : {})) as {
      data: unknown;
      error: { message?: string; code?: string } | null;
    };
    if (res?.error) {
      const missing = res.error.code === "PGRST202" || /could not find the function|does not exist/i.test(res.error.message ?? "");
      return {
        status: "unverifiable",
        checked_at,
        scope,
        first_problem: null,
        note: missing
          ? "audit_log_verify() is not present in this database. Migration 0007 defines it AND the " +
            "audit_log_chain trigger that computes prev_hash/hash — HANDOFF records 0007 as written but " +
            "not applied. If that is the case here the chain is not merely unverified, it is ABSENT: " +
            "every row was inserted with a NULL hash. Apply 0007 before this panel can mean anything."
          : "the verifier could not be run; the chain is neither confirmed nor refuted. Retry, then check the server log.",
      };
    }
    const problems = (Array.isArray(res?.data) ? res.data : []) as {
      id?: number; created_at?: string; problem?: string;
    }[];
    if (problems.length === 0) {
      return {
        status: "intact",
        checked_at,
        scope,
        first_problem: null,
        note: "empty result = every row's hash re-derives from its predecessor (lib/audit.ts).",
      };
    }
    const first = problems[0];
    return {
      status: "broken",
      checked_at,
      scope,
      first_problem: {
        id: typeof first?.id === "number" ? first.id : null,
        at: typeof first?.created_at === "string" ? first.created_at : null,
        problem: typeof first?.problem === "string" ? first.problem : "unspecified",
      },
      note:
        "A hash mismatch on the EARLIEST rows usually means those rows predate migration 0007 (inserted " +
        "with NULL hash before the chain trigger existed), not that anything was altered. A mismatch that " +
        "starts mid-chain is the tampering signal this ledger is for. Compare first_problem.at against " +
        "when 0007 was applied before escalating.",
    };
  } catch (e) {
    // `db.rpc` can also reject outright (transport, or a stub that refuses to
    // invent an answer). Still unverifiable — never green by omission.
    console.error("[ops:activity] audit_log_verify failed", e);
    return {
      status: "unverifiable",
      checked_at,
      scope,
      first_problem: null,
      note: "the verifier call itself failed; the chain is neither confirmed nor refuted (logged server-side).",
    };
  }
}

/**
 * The P&C denylist (X11.1 + X8.2), joined in rather than assumed.
 *
 * `audit_log` is in no cascade — `PATCH /api/chat/threads` propagates `private`
 * to the deal rows the release worker reads and stops there — so a flagged
 * thread's activity is fully visible as metadata to anything that reads the
 * ledger and does not do this.
 *
 * SATURATING A CAP IS A REFUSAL. A `.limit()` that comes back full means the
 * denylist is short by an unknown number of ids, and a redaction filter that is
 * short is not a redaction filter; serving the timeline anyway would present a
 * partly-filtered result as a filtered one. There is no version of this route
 * that answers with a denylist it knows is incomplete.
 */
async function loadDenylist(db: SupabaseClient, tenantFilter: string | null): Promise<Set<string>> {
  /*
   * PAGED, not capped. The previous form set its saturation guard at 2 000
   * against a query PostgREST truncates at `db-max-rows` (1 000 by default), so
   * `length >= 2000` could never fire: the denylist came back short and the
   * envelope reported that the filter had held. See `fetchAllPrivate`.
   */
  // Keyset, not offset: `.order()` fixes the sort, not the offset, so a row
  // flagged private DURING the walk shifts every later row right by one and the
  // walk skips exactly one — a silent hole in a confidentiality filter.
  const scoped = (table: string, cols: string) => (after: string | null, limit: number) => {
    let q = db.from(table).select(cols).eq("private", true).order("id").limit(limit);
    if (tenantFilter) q = q.eq("tenant_id", tenantFilter);
    if (after) q = q.gt("id", after);
    return q;
  };

  const threads = await fetchAllPrivate<{ id: string; linked_refs?: unknown }>(
    "chat_threads", scoped("chat_threads", "id, linked_refs") as never,
  );
  const rowSets: { id: string }[][] = await Promise.all(
    PRIVATE_ROW_TABLES.map((t) => fetchAllPrivate<{ id: string }>(t, scoped(t, "id") as never)),
  );

  const flagged = rowSets.flatMap((rows) => rows.map((x) => x.id));
  return privateDenylist(threads, flagged);
}

/**
 * The envelope. UNCONDITIONAL — every field, on every response, whatever the
 * data looked like. The two ledger defects ride out with the rows they distort,
 * because a caveat kept in a design document is a caveat the reader of a JSON
 * response does not have.
 *
 * Note there is no count of EXCLUDED entries anywhere, and this text ships
 * identically when nothing was excluded: "3 entries withheld" would disclose
 * that a desk has claimed P&C on a live deal, which is commercially meaningful
 * on its own (`/api/ops/tenants` establishes this rule; it holds here).
 */
function envelope(o: { scan: number; limit: number; saturated: boolean; tenantFiltered: boolean }) {
  return {
    redaction:
      "X11.1: metadata and actions only. No message bodies, no extracted evidence payloads, and no " +
      "audit_log.tool_call — the payload carries broker emails, free-text P&C reasons and derived " +
      "commercial values. Content drill-down is a separate action requiring a non-empty reason " +
      "(ops:content_access) and is not served by this route.",
    private_exclusion:
      "Entries linked to P&C-flagged threads (X8.2) and their derivative rows are omitted entirely, and " +
      "no count of omitted entries is reported — a count would itself disclose that the desk has claimed " +
      "P&C. This notice is unconditional: its presence says nothing about whether anything was excluded.",
    tenant_filter_caveat:
      "A tenant filter matches EITHER audit_log.tenant_id OR tool_call->>tenant_id, because neither alone is " +
      "complete. The column was added recently and is NULL on every HISTORICAL row, so filtering on it alone " +
      "would silently drop everything written before that change; the payload key is populated only by the " +
      "~26 of ~50 appendAuditLog call sites that pass one. So a tenant-filtered timeline is still a SUBSET of " +
      "that tenant's real activity — smaller the further back you look — and entries.tenant_id is null for " +
      "any older action whose call site recorded no tenant. " +
      (o.tenantFiltered
        ? "This read IS tenant-filtered, so every unattributed entry in the range was dropped by the database."
        : "This read is platform-wide; attribution.without_tenant is how many entries a tenant filter would drop."),
    attribution_caveat:
      "?user_id= and entries[].by are BEST EFFORT. audit_log.actor holds the ACTION name (it is " +
      "appendAuditLog's second parameter and all ~50 call sites pass a verb: \"admin:invite\", " +
      "\"worker:extract\"); the human is tool_call.actor and only ~4 routes write it. An empty result under " +
      "?user_id= means 'no attributed action', NEVER 'this user did nothing'. Per-user filtering needs a " +
      "real actor column before it can be trusted.",
    window: o.saturated
      ? `TRUNCATED: the scan of ${o.scan} rows came back full, so entries end at the ${o.limit}-row page and ` +
        "older matching activity exists beyond it. Narrow with ?since=/?until= or ?action_prefix= — do not " +
        "read the oldest entry shown as the start of anything."
      : `complete for these filters: the scan of up to ${o.scan} rows was not saturated, so nothing matching ` +
        `was left behind (the page itself still shows at most ${o.limit}).`,
    chain_note:
      "chain.checked_at is when THIS request ran audit_log_verify() — the panel is computed inline, not " +
      "cached. status is one of intact / broken / unverifiable; unverifiable is never to be read as green.",
  };
}
