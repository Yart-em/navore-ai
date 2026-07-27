import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { bearerToken, isRetryableAuthError, parseJwtClaims } from "@/lib/read-auth";

/**
 * The operator trust boundary (Market-Execution-SOW X11.1).
 *
 * `authenticateRead` hands back an ANON-key client carrying the caller's token,
 * so RLS is still the thing enforcing isolation and a bug in that file costs a
 * tenant its own rows. This function hands back the SERVICE-ROLE client, which
 * bypasses RLS on every table in the schema. There is no second wall behind it.
 * A bug here costs every desk on the platform, at once, silently.
 *
 * So the shape is: verify the token exactly the way `authenticateRead` does
 * (including its 503-not-401 rule for an auth-service outage), then require a
 * live row in `platform_operators` (0045), then and only then construct the
 * admin client. Every branch that cannot reach a definite "yes" returns a
 * refusal, including the ones that failed for infrastructural reasons — there is
 * no path through this function that degrades to open.
 *
 * `authenticateOperator` and the redaction helpers below live in one file on
 * purpose: they are two halves of the same boundary. The gate decides who may
 * read across tenants; the helpers decide what "across tenants" is allowed to
 * contain. Splitting them is how one gets updated and the other does not.
 */

export interface OperatorAuthOk {
  ok: true;
  /** auth.users.id of the human behind the token — from the VERIFIED response. */
  operatorId: string;
  /**
   * SERVICE-ROLE client. Tenant RLS is bypassed by design (X11.1): the cockpit's
   * whole purpose is the cross-tenant view, and `audit_log` is `revoke all` from
   * `authenticated` (0010) so there is no RLS-scoped way to read it at all.
   * Never hand this to a caller that has not passed the allowlist check above.
   */
  db: SupabaseClient;
}

export interface OperatorAuthErr {
  ok: false;
  status: number;
  error: string;
}

export type OperatorAuth = OperatorAuthOk | OperatorAuthErr;

/**
 * Verify the bearer token, then check the operator allowlist. Fail closed.
 */
export async function authenticateOperator(authorization: string | null): Promise<OperatorAuth> {
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    return { ok: false, status: 500, error: "not configured (SUPABASE_URL / SUPABASE_ANON_KEY)" };
  }
  // Checked HERE rather than left to `supabaseAdmin()`'s throw. That throw would
  // surface from inside the try/catch of whichever route called us and be
  // reported as an unexplained 500 after the caller had already been told they
  // are an operator. The invariant this repo states for workers holds for gates
  // too: say "not configured", never degrade.
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return { ok: false, status: 500, error: "not configured (SUPABASE_SERVICE_ROLE_KEY)" };
  }

  const token = bearerToken(authorization);
  if (!token) return { ok: false, status: 401, error: "Authorization: Bearer <supabase access token> required" };

  /**
   * The `anon` and `service_role` keys are themselves JWTs — the first is
   * published to every browser, the second is the credential this gate exists to
   * ration. Neither carries a `sub`, so `getUser` should reject them; refusing
   * them by their `role` claim first means the gate does not depend on that
   * being true of every future GoTrue version. Only a present-and-wrong claim is
   * rejected: an absent one falls through to verification, which is the check
   * that actually decides.
   */
  const claims = parseJwtClaims(token);
  if (typeof claims?.role === "string" && claims.role !== "authenticated") {
    return { ok: false, status: 401, error: "invalid or expired token" };
  }

  const anon = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Signature + expiry verified by Supabase Auth. An UNREACHABLE auth service is
  // a 503, never a 401 — same rule and same reason as `authenticateRead`: an
  // outage must not read as "your token is bad", because clients respond to a
  // 401 by dropping the session. Getting this wrong on the OPS surface is worse
  // than on the read surface: the cockpit is what an operator opens DURING an
  // outage, and a gate that logs them out mid-incident is a gate that removes
  // the only person who can see what is happening.
  let userId: string | null = null;
  try {
    const { data, error } = await anon.auth.getUser(token);
    if (error) {
      // The SAME predicate the tenant read surface uses — it was two copies,
      // and only one of them was ever tested.
      if (isRetryableAuthError(error)) return { ok: false, status: 503, error: "auth service unavailable — retry" };
      return { ok: false, status: 401, error: "invalid or expired token" };
    }
    /**
     * The id comes from the VERIFIED response, never from `parseJwtClaims(...).sub`.
     *
     * `authenticateRead` reads `tenant_id` out of the unverified payload and that
     * is sound there, because the database re-derives the same claim through
     * `current_tenant_id()` and RLS is what actually scopes the rows — the claim
     * is a hint, not the decision. Here the allowlist lookup IS the decision, so
     * an unverified `sub` would mean a forged payload selects which operator row
     * we match against. Same-looking line of code, opposite consequence.
     */
    userId = typeof data?.user?.id === "string" && data.user.id ? data.user.id : null;
  } catch {
    return { ok: false, status: 503, error: "auth service unreachable — retry" };
  }
  if (!userId) return { ok: false, status: 401, error: "invalid or expired token" };

  const db = supabaseAdmin();
  const { data: operator, error: lookupErr } = await db
    .from("platform_operators")
    .select("user_id")
    .eq("user_id", userId)
    .is("revoked_at", null)
    .maybeSingle();

  /**
   * A FAILED LOOKUP IS NOT A DENIAL, IT IS AN UNKNOWN — and it must not be
   * dressed up as either "yes" or "no".
   *
   * `supabase-js` resolves rather than rejects, so an undestructured error would
   * leave `operator` null and land silently in the 403 branch below. That is
   * fail-closed, which is the right direction, but it tells a real operator
   * "you are not authorised" during a database blip and puts that sentence in
   * front of the person diagnosing the blip. 503 refuses the request and says
   * why. The one answer that is never allowed is proceeding.
   */
  if (lookupErr) {
    return { ok: false, status: 503, error: "the operator allowlist could not be read — retry" };
  }
  if (!operator) {
    // Deliberately the same sentence for "not enrolled" and "revoked". The
    // distinction is in the ledger, not in a reply to someone who is not an
    // operator — telling a caller that their access was revoked confirms it once
    // existed, which is more than a stranger should learn from a 403.
    return { ok: false, status: 403, error: "platform operator access required" };
  }

  return { ok: true, operatorId: userId, db };
}

// ─────────────────────────────────────────────────────────────────────────────
// Watching the watchers (X11.1)
// ─────────────────────────────────────────────────────────────────────────────

/** X11.1's exact action name. One literal, so the Activity tab's prefix filter can rely on it. */
export const OPS_VIEW_ACTION = "ops:view";

export interface OpsViewDescriptor {
  /** Which cockpit view was read, e.g. "tenants". */
  view: string;
  /** The tenant this read was narrowed to, or null for the whole platform. */
  tenantFilter: string | null;
  /** Any further narrowing, recorded so the entry describes the read that happened. */
  params?: Record<string, unknown>;
}

export type OpsViewLogResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * Append the `ops:view` entry for an operator read. CALL THIS BEFORE THE QUERY,
 * and refuse the request if it fails.
 *
 * `/api/admin` does the opposite — it returns `audited: false` with a 200 when
 * the append fails — and that is right THERE, because the desk-visibility write
 * has already committed and a 500 would tell an owner a change did not happen
 * when it did. Nothing is committed here yet. A read can still be abandoned, so
 * the stronger option is available and X11.1 asks for it in as many words:
 * "operator access is not exempt from the ledger". An unlogged cross-tenant read
 * is the one thing this section exists to make impossible, and serving it with a
 * cheerful `audited: false` would make the ledger advisory.
 *
 * The failure mode this prevents by name: an operator opens the cockpit during a
 * partial database incident, `audit_log` inserts are failing, and every tenant
 * on the platform gets read with no record that anyone looked.
 */
export async function logOpsView(
  db: SupabaseClient,
  operatorId: string,
  descriptor: OpsViewDescriptor,
): Promise<OpsViewLogResult> {
  try {
    await appendAuditLog(db, OPS_VIEW_ACTION, {
      operator_id: operatorId,
      /*
       * `actor` and `tenant_id` are written because two readers require those
       * exact keys, and without them the cockpit's central promise — "opening
       * a desk's timeline puts you in that timeline" — was false twice over:
       *
       *   `redactAuditRow` reads the human from `tool_call.actor`, so every
       *   ops:view entry rendered `by: null` — a read by nobody.
       *
       *   `/api/ops/activity` filters on `tool_call->>tenant_id`, so an
       *   ops:view of ONE desk was dropped from precisely that desk's
       *   filtered timeline. The read that most needs to be visible was the
       *   one guaranteed to be missing.
       *
       * `tenant_id` is only set for a scoped read; a platform-wide sweep
       * belongs to no single tenant and must not be attributed to one.
       */
      actor: operatorId,
      ...(descriptor.tenantFilter ? { tenant_id: descriptor.tenantFilter } : {}),
      view: descriptor.view,
      tenant_filter: descriptor.tenantFilter,
      ...(descriptor.params ? { params: descriptor.params } : {}),
    });
    return { ok: true };
  } catch (e) {
    console.error(`[ops:view] AUDIT APPEND FAILED operator=${operatorId} view=${descriptor.view}`, e);
    return {
      ok: false,
      status: 503,
      error:
        "the operator access ledger is unavailable, so this read was not served — " +
        "an unlogged cross-tenant read is not an option (X11.1)",
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The P&C exclusion (X11.1 redaction rule + HANDOFF's "join it in, do not
// assume it")
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The `linked_refs` keys that `PATCH /api/chat/threads` cascades a P&C claim to.
 *
 * Kept as data rather than folded into the scan below because it is the list
 * that says what a flagged thread REACHES, and it is copied from the route that
 * does the reaching. It is deliberately WIDER than that route's `PRIVATE_CASCADE`
 * (which covers only `negotiations`/`fixtures`/`evidence`, the three the release
 * worker reads): `cargo_order_id` and `estimate_id` are linked by desks and are
 * not flagged on their own rows, so if the ops view keyed only on the row flag
 * they would be exactly the derivatives that stayed visible.
 */
export const PRIVATE_LINK_KEYS = [
  "negotiation_id", "cargo_order_id", "fixture_id", "evidence_id", "estimate_id",
] as const;

/**
 * Actions that ARE a P&C claim, whatever ids they happen to carry.
 *
 * `market:private_flag` is the entry written when a desk exercises the hatch. It
 * would usually be caught by the id scan anyway — its `source_id` names a row
 * that is now private — but only if the cascade SUCCEEDED, and the route that
 * writes it reports in its own response that a cascade can fail ("was NOT marked
 * private"). A guarantee that holds except when the underlying write failed is
 * not a guarantee, so this class is dropped by name as well.
 */
export const PRIVATE_BY_CONSTRUCTION_ACTIONS: readonly string[] = ["market:private_flag"];

/**
 * Every id an ops view must treat as untouchable, from the flagged threads and
 * the separately-flagged deal rows.
 *
 * Lower-cased because uuids reach `tool_call` from route params, PostgREST and
 * hand-written worker payloads, and a case mismatch here is a silent miss in a
 * confidentiality filter.
 */
/**
 * Fetch EVERY row of a completeness-critical read, by KEYSET pagination.
 *
 * ── Why paging at all ─────────────────────────────────────────────────────
 *
 * PostgREST truncates a response at its `db-max-rows` setting BEFORE any
 * client-side length check can see it. Several ops routes guarded saturation
 * with `rows.length >= CAP` where CAP sat ABOVE that ceiling — 2 000, 5 000,
 * 20 000 against a default of 1 000 — so the guard could never fire. The
 * denylist came back short, every route reported the filter had held, and a
 * P&C-flagged deal became visible in a cross-tenant operator view.
 *
 * ── Why KEYSET, and not `.range()` ────────────────────────────────────────
 *
 * The first version of this helper used OFFSET paging and claimed, in this
 * comment, that `.order()` made it safe: "range() without it is unspecified,
 * so a concurrent insert can shift the window and skip a row". That is wrong,
 * and it was wrong in the one place where being wrong is most expensive.
 * `.order()` fixes the SORT. It does nothing about the OFFSET. Denylist ids are
 * random uuids, so a row flagged private DURING the walk lands at a random
 * position — and if it sorts before the current offset, every later row shifts
 * right by one and the walk skips exactly one row. A concurrent delete loses one
 * the other way. Reproduced: a six-row table with one insert between pages
 * returned `b,c,d,d,e,f,g` — `a` silently absent from the denylist, while the
 * envelope reported the exclusion held.
 *
 * Keyset paging is immune: each page asks for rows strictly after the last key
 * we actually saw, so a concurrent write can add or remove rows without moving
 * anything we have not read yet. It also drops the growing-OFFSET cost, which
 * on a partitioned table is a re-scan per page.
 *
 * The caller supplies `keyOf` because only the caller knows which column its
 * query orders by, and that column MUST be unique — a non-unique cursor either
 * skips the rest of a tie or loops on it forever.
 *
 * ── Ordering ──────────────────────────────────────────────────────────────
 *
 * These reads are for COMPLETENESS, not presentation: a denylist, a set of
 * message ids to count, a set of prior incidents to fold against. The order
 * rows arrive in is irrelevant to every caller, which is what lets the cursor
 * column be the primary key rather than whatever the caller would have sorted
 * by for display.
 *
 * `HARD_CEILING` is a runaway stop, not a cap: crossing it THROWS. That is the
 * one case where refusing is right, because past it we can no longer promise
 * the result is whole and the caller must not be told otherwise.
 */
const PAGE_SIZE = 1000;
const HARD_CEILING = 200_000;
/** Runaway stop on round trips, independent of how many rows each returns. */
const MAX_REQUESTS = 5_000;

export interface PageResult<T> {
  data: T[] | null;
  error: { message: string } | null;
}

/** A page request: rows strictly after `after` (null on the first page). */
export type KeysetPage<T> = (after: string | null, limit: number) => PromiseLike<PageResult<T>>;

async function fetchAllKeyed<T>(
  what: string,
  consequence: string,
  keyOf: (row: T) => string,
  page: KeysetPage<T>,
  maxRows?: number,
): Promise<{ rows: T[]; truncated: boolean }> {
  const out: T[] = [];
  let after: string | null = null;
  /*
   * A REQUEST bound as well as a row bound.
   *
   * The row ceiling does not bound the walk on its own: a server returning one
   * row per page reaches `maxRows` only after `maxRows` round trips. With
   * RELEASE_SCAN = 2 000 across four market tables that is 8 000 sequential
   * requests inside a 60 s budget — a hang, not a refusal.
   *
   * An ABSOLUTE number, not one derived from `maxRows / PAGE_SIZE`: deriving it
   * assumes full pages, which is exactly the assumption about the server's
   * behaviour that this whole helper exists to avoid making. A server legitimately
   * capping pages small is not a fault; a server that never finishes is.
   */
  const maxRequests = MAX_REQUESTS;
  for (let requests = 0; ; requests++) {
    if (requests >= maxRequests) {
      throw new Error(
        `${what} did not finish in ${maxRequests} requests — the source is returning tiny pages. ${consequence}`,
      );
    }
    const { data, error } = await page(after, PAGE_SIZE);
    // A failed page is NOT an empty page. Returning what we have would serve a
    // result short by an unknown amount while reporting that it was complete.
    if (error) throw new Error(`${what}: ${error.message} — ${consequence}`);
    const rows = data ?? [];
    /*
     * An empty page is the ONLY honest terminator: any non-empty page may have
     * been clamped by db-max-rows, so "fewer than we asked for" cannot mean
     * "that was the end". This costs one extra round trip per walk, which is
     * the price of not guessing the server's cap.
     */
    if (rows.length === 0) return { rows: out, truncated: false };
    out.push(...rows);

    /*
     * STRICTLY greater. `>=` threw on a COMPLETE read of exactly `maxRows` — a
     * platform with exactly 20 000 messages in the window 500'd the whole
     * detection cycle and reported it as truncated when nothing had been cut.
     * A ceiling is a limit on what we will accept, not on what may exist.
     */
    if (typeof maxRows === "number" && out.length > maxRows) {
      return { rows: out.slice(0, maxRows), truncated: true };
    }
    if (out.length > HARD_CEILING) {
      throw new Error(`${what} exceeded ${HARD_CEILING} rows — refusing rather than continuing. ${consequence}`);
    }
    /*
     * EVERY PAGE IS VERIFIED ASCENDING AND ABOVE THE CURSOR.
     *
     * Keyset paging is correct only if the source orders by the cursor column
     * and that column is unique. Both were conventions held by nothing: an
     * adversarial round deleted `.order("id")` from three call sites and every
     * test stayed green, and a modelled unordered source returned 9 unique rows
     * of 20 while reporting `truncated: false` — eleven rows missing from a
     * confidentiality filter, under an envelope saying the filter held.
     *
     * Checking only that the LAST key advanced is not enough: a DESCENDING
     * source advances too (it hands back the top of the range, then the top of
     * what remains) while skipping everything below its first page. So each
     * page is verified to be strictly ascending, and to start above the cursor.
     * Those two properties together are exactly what makes the walk complete,
     * and they are cheap to confirm on data we already hold.
     *
     * There is no salvage path — an unordered source cannot be paged by keyset
     * at all — so this refuses rather than degrades.
     */
    let previous: string | null = after;
    for (const row of rows) {
      const k = keyOf(row);
      if (typeof k !== "string" || k === "") {
        throw new Error(`${what}: the paging cursor is empty — the walk cannot advance. ${consequence}`);
      }
      if (previous !== null && k <= previous) {
        throw new Error(
          `${what}: page rows are not strictly ascending by the cursor (${previous} then ${k}) — the source is ` +
          `not ordered by the cursor column, or the column is not unique. Rows are being skipped. ${consequence}`,
        );
      }
      previous = k;
    }
    after = previous;
  }
}

/**
 * A completeness-critical read that must be COMPLETE or throw.
 *
 * `maxRows` is a ceiling that is actually reachable, unlike the `.limit(N)`
 * these replaced: crossing it throws rather than silently serving a short list.
 */
export async function fetchAllComplete<T>(
  what: string,
  consequence: string,
  keyOf: (row: T) => string,
  page: KeysetPage<T>,
  maxRows?: number,
): Promise<T[]> {
  const { rows, truncated } = await fetchAllKeyed(what, consequence, keyOf, page, maxRows);
  if (truncated) throw new Error(`${what} exceeded ${maxRows} rows — ${consequence}`);
  return rows;
}

/**
 * The P&C exclusion inputs specifically — a complete list or an exception.
 *
 * A partial denylist under-FILTERS rather than under-displaying, so there is no
 * acceptable partial answer here.
 */
export function fetchAllPrivate<T extends { id: string }>(
  label: string,
  page: KeysetPage<T>,
): Promise<T[]> {
  return fetchAllComplete<T>(
    `the P&C exclusion could not be resolved (${label})`,
    "serving a filter we cannot promise is complete would disclose while reporting that it filtered",
    (r) => r.id,
    page,
  );
}

/**
 * Page up to a ceiling and SAY whether it was hit — for the one caller allowed
 * to report a partial answer, provided it admits to being partial.
 *
 * The release-lag panel reports `overdue_rows` as a FLOOR with a caveat, so
 * refusing outright would turn "at least 2 000 rows are overdue" into no number
 * at all, and skipping the table would report ZERO overdue — both understate a
 * contractual breach worse than an honest floor does.
 */
export function fetchUpTo<T>(
  what: string,
  consequence: string,
  keyOf: (row: T) => string,
  page: KeysetPage<T>,
  maxRows: number,
): Promise<{ rows: T[]; truncated: boolean }> {
  return fetchAllKeyed(what, consequence, keyOf, page, maxRows);
}

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}


/**
 * The ledger projection: exclude, THEN redact, THEN count. As a function,
 * because inside a route handler nothing could call it.
 *
 * An adversarial round changed `if (isPrivateDerivative(raw, denylist)) continue;`
 * to `if (false && isPrivateDerivative(raw, denylist)) continue;` in all THREE
 * ledger routes, and the whole 1121-test suite stayed green. The only guard was
 * `assert.match(src, /isPrivateDerivative\(/)` — a grep for the identifier,
 * which that edit preserves. Emptying the denylist by REPLACING the call was
 * caught; keeping the call and neutering it was not. That asymmetry is the
 * whole lesson: a grep proves a name is present, never that it is obeyed.
 *
 * The ORDER is load-bearing and is the second thing this function exists to
 * pin. `matched` and `shown` are both published, so a `matched++` moved above
 * the exclusion makes `matched − shown` an exact count of P&C-withheld
 * entries — the arithmetic channel the activity route spends 25 lines of
 * comment explaining that it closes. Nothing enforced the one line ordering
 * that closes it.
 */
export interface LedgerProjection {
  entries: (OpsAuditEntry & { tenant_id: string | null })[];
  /** Rows that SURVIVED the exclusion. Never a count of what it removed. */
  matched: number;
  withTenant: number;
  withActor: number;
}

export type LedgerRow = { actor?: string | null; created_at: string; tool_call?: unknown };

export function projectLedger(
  rows: LedgerRow[],
  denylist: Set<string>,
  limit: number,
): LedgerProjection {
  const entries: (OpsAuditEntry & { tenant_id: string | null })[] = [];
  let matched = 0;
  let withTenant = 0;
  let withActor = 0;
  for (const raw of rows) {
    // Exclusion BEFORE anything is derived from the row — including the
    // counters. A count computed over withheld entries is still those entries
    // leaking, one bit at a time.
    if (isPrivateDerivative(raw, denylist)) continue;
    matched++;
    const entry = redactAuditRow(raw);
    const tenantId = tenantOfRow(raw);
    if (tenantId) withTenant++;
    if (entry.by) withActor++;
    if (entries.length < limit) entries.push({ ...entry, tenant_id: tenantId });
  }
  return { entries, matched, withTenant, withActor };
}

/**
 * Per-tenant recent actions, excluded first — the tenants tab's half of the
 * same rule as `projectLedger`.
 *
 * Extracted after the same finding: neutering the exclusion here
 * (`if (false && isPrivateDerivative(…))`) was green, because the only guard
 * was a grep for the identifier. A timestamp derived from a withheld entry is
 * still that entry leaking — "this broker was active at 03:12" is exactly the
 * metadata a P&C clause covers.
 */
export function projectTenantActions(
  rows: LedgerRow[],
  denylist: Set<string>,
  tenantIds: string[],
  perTenantCap: number,
): Map<string, OpsAuditEntry[]> {
  const out = new Map<string, OpsAuditEntry[]>();
  const allowed = new Set(tenantIds);
  for (const raw of rows) {
    // BEFORE anything is derived from the row, including the bucket it lands in.
    if (isPrivateDerivative(raw, denylist)) continue;
    const tid = tenantOfRow(raw);
    if (!tid || !allowed.has(tid)) continue;
    const bucket = out.get(tid) ?? [];
    if (bucket.length < perTenantCap) bucket.push(redactAuditRow(raw));
    out.set(tid, bucket);
  }
  return out;
}

/**
 * The approval index: outreach id → the EARLIEST approval timestamp, excluded
 * first.
 *
 * "First entry wins" is load-bearing and was also unpinned — flipping it to
 * last-wins let a re-approval after a status flip overwrite the original
 * approval date, which the comment it replaced explicitly forbids. The caller
 * scans ascending.
 */
export function projectApprovalIndex(
  rows: LedgerRow[],
  denylist: Set<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of rows) {
    if (isPrivateDerivative(raw, denylist)) continue;
    const tc = raw.tool_call && typeof raw.tool_call === "object" ? (raw.tool_call as Record<string, unknown>) : {};
    const id = typeof tc.outreach_id === "string" ? tc.outreach_id : null;
    if (id && !out.has(id)) out.set(id, raw.created_at);
  }
  return out;
}

/**
 * The tenant predicate for `audit_log`, covering BOTH places a tenant id lives.
 *
 * History: `appendAuditLog` wrote only `{actor, tool_call}`, so the `tenant_id`
 * COLUMN was NULL on every row ever written and a filter on it matched nothing
 * — which renders as a platform where nobody has done anything, the most
 * convincing possible wrong answer. Routes therefore filtered on
 * `tool_call->>tenant_id`, which only the call sites that happen to include it
 * ever populate.
 *
 * The column is now written (`lib/audit.ts`, another session's change), so it
 * is correct for NEW rows and NULL for every historical one. Either filter
 * alone is wrong in a different direction, so this matches on either.
 *
 * The id is validated as a uuid before it is interpolated: a PostgREST `or=`
 * string is parsed, not parameterised, so an unvalidated value is an injection
 * into the filter that scopes one desk's timeline from another's.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function auditTenantFilter(tenantId: string): string | null {
  if (!UUID.test(tenantId)) return null;
  return `tenant_id.eq.${tenantId},tool_call->>tenant_id.eq.${tenantId}`;
}

/**
 * Is this ROW on the denylist, by any of the id columns it carries?
 *
 * The flows funnel's own exclusion — a FOURTH inline copy of this rule, which
 * nothing called and therefore nothing tested. Both
 * `if (!true && rowExcluded(…)) continue;` and dropping the `.filter()`
 * outright were green, and `!true &&` is a spelling the short-circuit lint does
 * not enumerate. The funnel counts every stage of every desk's pipeline, so a
 * dead exclusion here reports P&C-flagged deals as ordinary throughput.
 *
 * Lower-cased on both sides, like `privateDenylist` stores them.
 */
export function rowExcluded(row: Record<string, unknown>, keys: readonly string[], denylist: Set<string>): boolean {
  if (denylist.size === 0) return false;
  for (const k of keys) {
    const v = row[k];
    if (typeof v === "string" && denylist.has(v.toLowerCase())) return true;
  }
  return false;
}

/** The tenant a row is attributable to, from the payload the ledger carries. */
export function tenantOfRow(row: { tool_call?: unknown }): string | null {
  const tc = row.tool_call && typeof row.tool_call === "object" ? (row.tool_call as Record<string, unknown>) : {};
  return typeof tc.tenant_id === "string" && tc.tenant_id ? tc.tenant_id : null;
}

/**
 * The tables a P&C claim cascades to, alongside the flagged thread itself.
 *
 * One list, because it was FOUR — copied into every ops route — and a list that
 * exists four times is a list that will eventually differ in one of them, in
 * the direction of a table that stops being excluded.
 */
export const PRIVATE_ROW_TABLES = ["fixtures", "cargo_orders", "negotiations", "evidence"] as const;

/**
 * Build the P&C denylist from the database. THE input to every exclusion.
 *
 * Extracted because it was the last untested link in the chain: every route had
 * its own copy, and
 *
 *     return privateDenylist(threads.slice(0, 0), flagged.slice(0, 0));
 *
 * was green in all of them — as was the softer `const flagged: string[] = []`,
 * which is worse, because it discloses SOME flagged deals while looking
 * correct. Both leave every `.eq("private", true)` intact and contain no
 * literal short-circuit, so both new lints pass and `projectLedger` does its
 * job perfectly on an empty Set.
 *
 * Scope is optional: `tenantId` for a single-desk read, `tenantIds` for a page
 * of them, neither for the platform-wide sweep the anomaly cycle needs.
 */
export async function loadPrivateDenylist(
  db: SupabaseClient,
  scope: { tenantId?: string | null; tenantIds?: readonly string[] } = {},
): Promise<Set<string>> {
  const scoped = (table: string, cols: string) => (after: string | null, limit: number) => {
    let q = db.from(table).select(cols).eq("private", true).order("id").limit(limit);
    if (scope.tenantId) q = q.eq("tenant_id", scope.tenantId);
    if (scope.tenantIds) q = q.in("tenant_id", scope.tenantIds as string[]);
    if (after) q = q.gt("id", after);
    return q;
  };

  const threads = await fetchAllPrivate<{ id: string; linked_refs?: unknown }>(
    "chat_threads", scoped("chat_threads", "id, linked_refs") as never,
  );
  const rowSets: { id: string }[][] = await Promise.all(
    PRIVATE_ROW_TABLES.map((t) => fetchAllPrivate<{ id: string }>(t, scoped(t, "id") as never)),
  );
  return privateDenylist(threads, rowSets.flatMap((rows) => rows.map((x) => x.id)));
}

export function privateDenylist(
  threads: { id: string; linked_refs?: unknown }[],
  flaggedRowIds: (string | null | undefined)[] = [],
): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v) out.add(v.toLowerCase());
  };
  for (const t of threads) {
    add(t.id);
    const refs = t.linked_refs && typeof t.linked_refs === "object"
      ? (t.linked_refs as Record<string, unknown>)
      : {};
    for (const k of PRIVATE_LINK_KEYS) add(refs[k]);
  }
  for (const id of flaggedRowIds) add(id);
  return out;
}

/**
 * Does this audit row belong to a P&C-flagged thread or one of its derivatives?
 *
 * THE SCAN IS OVER THE PAYLOAD, KEYED ON THE DENYLIST — not over a list of
 * payload keys. That inversion is the whole point. `tool_call` is unversioned
 * jsonb written by forty-odd call sites: `via_thread_id` here, `source_id`
 * there, `fixture_id` in the matching routes, and whatever the next worker
 * invents. Enumerating the keys means the guarantee lapses the first time
 * somebody adds one, silently and in the direction of disclosure. The set of
 * private ids is closed and we hold it; the set of places an id can appear is
 * open. Match on the closed one.
 *
 * Cost is a JSON.stringify per row over payloads that are already small enough
 * to be worth hash-chaining — cheaper than the round trips the alternative
 * (resolving every id per row) would take.
 */
export function isPrivateDerivative(
  row: { actor?: string | null; tool_call?: unknown },
  denylist: Set<string>,
): boolean {
  if (typeof row.actor === "string" && PRIVATE_BY_CONSTRUCTION_ACTIONS.includes(row.actor)) return true;
  if (denylist.size === 0) return false;
  if (row.tool_call == null) return false;
  let blob: string;
  try {
    blob = JSON.stringify(row.tool_call).toLowerCase();
  } catch {
    // Unserialisable payload (a cycle should be impossible out of jsonb, but the
    // fallback direction is not a judgement call): withhold rather than disclose.
    return true;
  }
  for (const id of denylist) {
    if (blob.includes(id)) return true;
  }
  return false;
}

/** What an ops view may say about an audit entry. Metadata and the action, never the payload. */
export interface OpsAuditEntry {
  /** The action name. NB: `audit_log.actor` holds the ACTION — see `redactAuditRow`. */
  action: string;
  at: string;
  /** auth.users.id of the human, when the entry recorded one. Usually it did not. */
  by: string | null;
}

/**
 * Project an `audit_log` row down to what X11.1 permits.
 *
 * `tool_call` NEVER crosses this line. It is the payload half of the ledger and
 * it carries exactly what the redaction rule bans: `admin:invite` puts a broker's
 * email in it, `market:private_flag` puts the desk's free-text P&C reason in it,
 * the matching and extraction workers put derived commercial values in it. The
 * cockpit is metadata and actions; drilling into content is a separate,
 * reason-gated action (`ops:content_access`) that this route does not offer.
 *
 * The `action`/`by` split is not cosmetic. `appendAuditLog(db, actor, toolCall)`
 * names its second parameter `actor`, and every one of the ~40 call sites passes
 * an ACTION string to it ("admin:invite", "worker:extract"). So the column named
 * `actor` holds the verb, and the human — when anyone recorded one at all — is
 * `tool_call.actor`, written by a handful of routes. Reading the column as a
 * person is the mistake this function exists to stop someone making.
 */
export function redactAuditRow(row: {
  actor?: string | null;
  created_at: string;
  tool_call?: unknown;
}): OpsAuditEntry {
  const tc = row.tool_call && typeof row.tool_call === "object"
    ? (row.tool_call as Record<string, unknown>)
    : {};
  return {
    action: typeof row.actor === "string" && row.actor ? row.actor : "unknown",
    at: row.created_at,
    by: typeof tc.actor === "string" && tc.actor ? tc.actor : null,
  };
}
