import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { bearerToken, parseJwtClaims } from "@/lib/read-auth";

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
      const retryable = error.name === "AuthRetryableFetchError"
        || (typeof error.status === "number" && (error.status >= 500 || error.status === 429));
      if (retryable) return { ok: false, status: 503, error: "auth service unavailable — retry" };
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
 * Fetch EVERY row of a P&C exclusion input, paging until the source is
 * exhausted.
 *
 * ── Why this exists, and why a bigger cap was the wrong answer ────────────
 *
 * PostgREST truncates a response at its `db-max-rows` setting BEFORE any
 * client-side length check can see it. Three ops routes guarded saturation
 * with `rows.length >= CAP` where CAP was set ABOVE that ceiling — 2 000,
 * 5 000, 20 000 against a default of 1 000 — so the guard could never fire.
 * The denylist came back short, every route reported that the filter had held,
 * and a P&C-flagged deal became visible in a cross-tenant operator view. A
 * fourth route had no check at all and one unbounded query.
 *
 * `lib/pipeline/resolve.ts` already learned this and paginates for exactly the
 * same reason ("an unbounded select truncates at the PostgREST max-rows cap and
 * silently resolves 'unknown' for every vessel past the first page"). This is
 * that fix, applied to a confidentiality filter instead of a merge queue.
 *
 * A complete list beats a refusal: paging removes the choice between serving an
 * incomplete filter and serving nothing.
 *
 * `.order()` is mandatory — `range()` without it is unspecified, so a concurrent
 * insert can shift the window and skip a row, which here means a silent hole in
 * the denylist rather than a duplicate.
 *
 * `HARD_CEILING` is a runaway stop, not a cap: crossing it THROWS. That is the
 * one case where refusing is right, because past it we can no longer promise
 * the filter is whole and the caller must not be told otherwise.
 */
const PAGE = 1000;
const HARD_CEILING = 200_000;

/**
 * The pager itself, with the caller supplying what an incomplete answer would
 * COST — because that is the only part of the message worth reading.
 *
 * Split out of `fetchAllPrivate` when a second caller appeared that is not a
 * P&C filter at all: the anomaly cycle's prior-incident read. Reusing the
 * P&C-worded helper there would have printed "the P&C exclusion could not be
 * resolved" for a failure that has nothing to do with P&C, and a misleading
 * error is worse than a generic one.
 */
async function fetchAllPages<T>(
  what: string,
  consequence: string,
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  /**
   * An optional caller ceiling that is REACHABLE, unlike the `.limit(N)` this
   * replaces. A `.limit(20_000)` with a `length >= 20_000` guard behind it can
   * never fire, because PostgREST truncates at `db-max-rows` (1 000) first —
   * the guard compares against a number the response can never reach. Checked
   * here per page, so crossing it throws on the page that crosses it.
   */
  maxRows?: number,
): Promise<T[]> {
  const out: T[] = [];
  // `from` advances by the rows actually returned, not by PAGE — see below.
  for (let from = 0; ; ) {
    const { data, error } = await page(from, from + PAGE - 1);
    // A failed page is NOT an empty page. Returning what we have would serve a
    // result short by an unknown amount while reporting that it was complete.
    if (error) throw new Error(`${what}: ${error.message} — ${consequence}`);
    const rows = data ?? [];
    out.push(...rows);
    if (typeof maxRows === "number" && out.length >= maxRows) {
      throw new Error(`${what} exceeded ${maxRows} rows — ${consequence}`);
    }
    /*
     * TERMINATE ON AN EMPTY PAGE, AND ADVANCE BY WHAT WE ACTUALLY GOT.
     *
     * The obvious `if (rows.length < PAGE) return out` re-created the very bug
     * this helper exists to kill. `.range(from, from + 999)` ASKS for 1 000
     * rows; PostgREST then clamps the response to `db-max-rows`. If that
     * setting is anything below 1 000 — and nothing in this repo configures,
     * asserts or tests it — then every page comes back short, the condition
     * fires on the FIRST page, and we return a partial list while reporting it
     * complete. A client-side length check calibrated to an assumed server
     * setting is precisely what the docstring above warns against; it was
     * reintroduced two lines below the warning.
     *
     * Advancing by `rows.length` instead of by `PAGE` makes the walk correct
     * for ANY server-side cap: whatever the server chose to return is exactly
     * what we skip next time. An empty page is the only honest terminator,
     * because it is the only response that cannot have been truncated.
     */
    if (rows.length === 0) return out;
    from += rows.length;
    if (out.length >= HARD_CEILING) {
      throw new Error(`${what} exceeded ${HARD_CEILING} rows — refusing rather than continuing. ${consequence}`);
    }
  }
}

/**
 * Map with a BOUNDED number of in-flight requests.
 *
 * `Promise.all(ids.map(...))` reads as "run these", but with a page of 100
 * tenants and a `marketAccess()` that issues two queries each, it means 200
 * simultaneous statements from one request — enough to exhaust a Supabase
 * connection pool and take down the tenant-facing app to render an ops screen.
 * The page limit bounds the WORK; it does nothing to bound the CONCURRENCY,
 * and those are different problems.
 *
 * Order is preserved, so callers can still zip results against their input.
 */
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

export function fetchAllPrivate<T>(
  label: string,
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  return fetchAllPages(
    `the P&C exclusion could not be resolved (${label})`,
    "serving a filter we cannot promise is complete would disclose while reporting that it filtered",
    page,
  );
}

/**
 * Page a read whose COMPLETENESS is load-bearing, but which is not a P&C filter.
 *
 * The anomaly cycle's prior-incident read is the case this exists for. It was
 * `.limit(500)`, and anything past 500 open incidents was absent from `prior` —
 * so the fold treated a long-running incident as brand new and rewrote its
 * `first_seen` to now, its `count` to 1, and — because fresh rows upsert with
 * `acked_by: null` — ERASED the operator's acknowledgement, which also re-armed
 * paging for something a human had already picked up.
 *
 * The route already treats a FAILED prior read as fatal for exactly this
 * reason; a truncated one did the same damage without saying anything.
 */
/**
 * Page up to a ceiling and SAY whether it was hit — for the one caller that is
 * allowed to report a partial answer, provided it admits to being partial.
 *
 * Distinct from `fetchAllComplete`, which throws: the release-lag panel reports
 * `overdue_rows` as a FLOOR with a caveat attached, so refusing outright would
 * turn "at least 2 000 rows are overdue" into no number at all — and skipping
 * the table would report ZERO overdue, which understates a contractual breach
 * far worse than an admitted floor does.
 */
export async function fetchUpTo<T>(
  what: string,
  consequence: string,
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  maxRows: number,
): Promise<{ rows: T[]; truncated: boolean }> {
  const out: T[] = [];
  // Advance by rows returned, terminate on empty — same reasoning as
  // `fetchAllPages`: a short page means the server capped us, not that the
  // table ended.
  for (let from = 0; ; ) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw new Error(`${what}: ${error.message} — ${consequence}`);
    const rows = data ?? [];
    out.push(...rows);
    if (out.length >= maxRows) return { rows: out.slice(0, maxRows), truncated: true };
    if (rows.length === 0) return { rows: out, truncated: false };
    from += rows.length;
  }
}

export function fetchAllComplete<T>(
  what: string,
  consequence: string,
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  maxRows?: number,
): Promise<T[]> {
  return fetchAllPages(what, consequence, page, maxRows);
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
