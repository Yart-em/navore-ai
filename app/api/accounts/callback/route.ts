import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import {
  ConnectStateInvalid,
  PROVIDER_MAP,
  UnipileNotConfigured,
  buildAccountRow,
  consumeConnectNonce,
  decideBind,
  findRekeyCandidate,
  mergeIdentity,
  fetchUnipileAccount,
  isSuccess,
  parseNotify,
  releaseConnectNonce,
} from "@/lib/unipile-connect";
import { triggerConnectCascade } from "@/lib/backfill/connect-cascade";

export const runtime = "nodejs";

/**
 * POST /api/accounts/callback — Unipile's notify_url.
 *
 * A PUBLIC endpoint that writes with the service-role key, so it is the most
 * dangerous surface in the feature and everything here is about narrowing what
 * it is willing to believe:
 *
 *   WHO   — from a single-use nonce (0029), minted from the caller's verified
 *           JWT and burned by the database. Never from the body: a route that
 *           trusted `{tenant_id, account_id}` is a cross-tenant write primitive
 *           (SOW D4).
 *   WHAT  — the account id is verified against Unipile's own API before it is
 *           stored. Authorising WHO without WHAT still let a nonce-holder bind
 *           any string, including the literal "unknown" that `lib/unipile.ts`
 *           falls back to for unrecognised payloads — which would have diverted
 *           real inbound traffic into whichever tenant squatted it.
 *   WHOSE — (provider, provider_account_id) is unique GLOBALLY and
 *           `lib/ingest/store.ts` resolves message ownership from it, so a
 *           collision with another tenant's row is a 409, never a reassignment.
 *
 * Error bodies are generic. This endpoint is unauthenticated, and a Postgres
 * message names constraints and columns.
 */

/** Distinguishing "unknown nonce" from "expired nonce" to a stranger is a probe. */
const REJECTED = { error: "not authorised" };

export async function POST(req: NextRequest) {
  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    /* Unipile may notify with an empty body; the nonce in the URL still decides */
  }

  const notify = parseNotify(body, req.nextUrl.searchParams.get("state"));
  // A body with no account id tells us nothing — including the empty body
  // Unipile may send, which never reaches the nonce at all.
  if (!notify) return NextResponse.json({ error: "no account id" }, { status: 400 });
  if (!notify.state) return NextResponse.json(REJECTED, { status: 401 });

  // BEFORE the nonce is touched. Unipile may notify more than once for one
  // flow; spending the nonce on a "still connecting" message would 401 the
  // success that follows and lose a connection the broker completed.
  if (!isSuccess(notify.status)) {
    return NextResponse.json({ ok: true, connected: false, status: notify.status });
  }

  const db = supabaseAdmin();

  // Burn the nonce FIRST, before any outbound call: an unauthorised caller must
  // not be able to make us issue Unipile requests, and a replay must lose the
  // race at the database rather than at the vendor.
  let tenantId: string;
  let provider: keyof typeof PROVIDER_MAP;
  try {
    const v = await consumeConnectNonce(db, notify.state);
    tenantId = v.tenantId;
    provider = v.provider;
  } catch (e) {
    if (e instanceof ConnectStateInvalid) return NextResponse.json(REJECTED, { status: 401 });
    // A database failure is ours, not the caller's, and must not read as a forgery.
    return NextResponse.json({ error: "connection could not be completed" }, { status: 500 });
  }

  // WHAT: does Unipile actually know this account, under our API key?
  let account: Awaited<ReturnType<typeof fetchUnipileAccount>>;
  try {
    account = await fetchUnipileAccount(notify.accountId);
    if (!account) {
      /*
       * The nonce stays BURNED here, deliberately, unlike the throw path below.
       * A 404 is Unipile telling us the id is not ours, which is the forged-id
       * case single-use exists for — releasing would hand an attacker unlimited
       * retries on one nonce. The cost is that a 404 from replication lag also
       * loses the connection; that is recoverable by reconnecting, and a
       * bypassable nonce is not recoverable at all.
       */
      await appendAuditLog(db, "channel_account.unknown_account", {
        tenant_id: tenantId,
        provider,
        provider_account_id: notify.accountId,
      }).catch(() => {});
      return NextResponse.json({ error: "unknown account" }, { status: 400 });
    }
  } catch (e) {
    // Could not check ≠ checked and fine. Nothing was written, and the failure
    // is OURS or the vendor's — so give the nonce back, or Unipile's retry
    // would 401 forever and a completed connection would be lost to a 15-second
    // timeout.
    await releaseConnectNonce(db, notify.state).catch(() => {});
    if (e instanceof UnipileNotConfigured) {
      return NextResponse.json({ error: "not configured" }, { status: 503 });
    }
    return NextResponse.json({ error: "account could not be verified" }, { status: 502 });
  }

  const channel = PROVIDER_MAP[provider].channel;

  const bind = async () => {
    // Read on the GLOBAL unique key, not scoped to this tenant: the collision we
    // most need to see is the one with somebody else's row.
    const { data: existing, error: readErr } = await db
      .from("channel_accounts")
      .select("id, tenant_id, status, identity")
      .eq("provider", "unipile")
      .eq("provider_account_id", notify.accountId)
      .maybeSingle();
    if (readErr) throw new Error(readErr.message);
    return { existing: existing ?? null, decision: decideBind(existing ?? null, tenantId) };
  };

  let outcome: { action: string; conflicted: boolean } | null = null;
  try {
    let { existing, decision } = await bind();

    if (decision.action === "insert") {
      /*
       * X33.2 — before inserting, the rekey case: a RECONNECT mints a new
       * provider_account_id, and the desk's existing row for the same mailbox
       * (proven by an identity overlap) must be re-keyed, never duplicated —
       * otherwise every send keeps 404ing against the stale id and the desk
       * has two rows for one mailbox.
       */
      const { data: tenantAccounts, error: taErr } = await db
        .from("channel_accounts")
        .select("id, tenant_id, channel, provider_account_id, status, identity")
        .eq("provider", "unipile")
        .eq("channel", channel)
        .eq("tenant_id", tenantId) // bounty #8: the window was GLOBAL — past 200 shared accounts the candidate's presence was Postgres-order luck
        .order("created_at", { ascending: true }) // deterministic first-overlap-wins
        .limit(200);
      if (taErr) throw new Error(taErr.message);
      const rekey = findRekeyCandidate(
        (tenantAccounts ?? []) as never,
        tenantId,
        channel,
        { emails: account.emails, handles: account.handles },
      );
      if (rekey) {
        const { data: rekeyed, error: rkErr } = await db
          .from("channel_accounts")
          .update({
            provider_account_id: notify.accountId,
            status: "active",
            identity: mergeIdentity(
              (tenantAccounts ?? []).find((a) => (a as { id: string }).id === rekey.id)
                ? ((tenantAccounts ?? []).find((a) => (a as { id: string }).id === rekey.id) as { identity: unknown }).identity
                : null,
              { hosted_provider: provider, emails: account.emails, handles: account.handles },
            ),
          })
          .eq("id", rekey.id)
          .eq("tenant_id", tenantId) // belt and braces
          .neq("status", "revoked")
          .select("id")
          .maybeSingle();
        if (rkErr) throw new Error(rkErr.message);
        if (!rekeyed) throw new Error("rekey raced a disconnect — the human's revoke stands, nothing written");
        outcome = { action: "rekeyed", conflicted: false };
        await appendAuditLog(db, "channel_account.rekeyed", {
          tenant_id: tenantId,
          channel,
          old_provider_account_id: rekey.provider_account_id,
          new_provider_account_id: notify.accountId,
        });
      }
    }

    if (decision.action === "insert" && !outcome) {
      const { error } = await db
        .from("channel_accounts")
        .insert(buildAccountRow(tenantId, provider, notify.accountId, account));
      if (error && error.code !== "23505") throw new Error(error.message);
      if (error) {
        // Lost an insert race. The winner may be ANOTHER tenant, so re-read and
        // re-decide rather than assuming the row is now ours — assuming it was
        // the bug that reported `connected: true` for a bind that never happened.
        ({ existing, decision } = await bind());
        if (decision.action === "insert") {
          // The winner vanished between the violation and the re-read. Insert
          // for real this time; a second failure is a genuine error, because
          // returning `connected: true` here would report a row that is not there.
          const retry = await db
            .from("channel_accounts")
            .insert(buildAccountRow(tenantId, provider, notify.accountId, account));
          if (retry.error) throw new Error(retry.error.message);
        }
      }
    }

    if (decision.action === "reactivate" && existing) {
      const { data, error } = await db
        .from("channel_accounts")
        .update({
          status: "active",
          // Rows created before `identity` was written, and rows whose sign-in
          // we now know, get it backfilled — the connection page reads it to
          // tell Gmail from Outlook.
          // MERGED, not replaced. Overwriting the column would wipe the
          // own-origin addresses on every reconnect and silently re-open the
          // echo chamber — harmless only while nothing populated them.
          identity: mergeIdentity(existing.identity, {
            hosted_provider: provider,
            emails: account.emails,
            handles: account.handles,
          }),
        })
        .eq("id", existing.id)
        .eq("tenant_id", tenantId) // belt and braces: the id came from a global read
        .select("id")
        .maybeSingle();
      if (error) throw new Error(error.message);
      // A zero-row update is not a success: the row moved or was deleted under
      // us, and reporting `connected: true` for it is the same lie as above.
      if (!data) throw new Error("reactivate matched no row");
    }

    outcome = outcome ?? { action: decision.action, conflicted: decision.action === "conflict" };
  } catch {
    /*
     * Nothing was written on this path either — the bind() SELECT failing is our
     * database, not the caller — so the nonce goes back. It did not, so a single
     * transient Postgres error permanently destroyed a connection the broker had
     * completed: Unipile's retry then 401s on the spent nonce forever. Exactly
     * the failure releaseConnectNonce was written to prevent, missed one branch
     * away from where it was applied.
     */
    await releaseConnectNonce(db, notify.state).catch(() => {});
    return NextResponse.json({ error: "connection could not be completed" }, { status: 500 });
  }

  if (!outcome) {
    // Unreachable by construction (every branch sets it); a guard because the
    // alternative is reporting connected:true on a path that did nothing.
    return NextResponse.json({ error: "connection produced no outcome" }, { status: 500 });
  }

  // The account id is the opaque identifier Unipile gave us, never a credential.
  // Audit failure must not turn a completed bind into a 500 the vendor retries.
  await appendAuditLog(db, `channel_account.${outcome.action}`, {
    tenant_id: tenantId,
    provider,
    channel,
    provider_account_id: notify.accountId,
    // What Unipile says this account is. Recorded rather than enforced: the
    // expected enum values are unverified against a live account, and refusing
    // a real connection on an unverified constant is the worse failure.
    unipile_type: account?.type ?? null,
    expected_type: PROVIDER_MAP[provider].unipile,
  }).catch(() => {});

  if (outcome.conflicted) {
    // Deliberately vague: the response must not confirm which other tenant
    // holds the account.
    return NextResponse.json({ error: "account already connected elsewhere" }, { status: 409 });
  }

  /*
   * X27.6 — the connect hook: backfill → mine → resolve, automatically, for
   * every connected source. Fired on ANY successful bind outcome (insert,
   * rekeyed, reactivate AND noop — a sync_success on an already-active
   * account is exactly the "catch up the gap" case).
   *
   * Origin: APP_ORIGIN, NEVER req.nextUrl.origin. This route is public; a
   * forged Host header would otherwise receive the worker secret in the
   * trigger's auth header. The trigger is awaited (a 202 needs a dispatched
   * request, not a hope) but can never break the response — the account IS
   * connected either way; a trigger failure is audited, loudly, and the
   * hourly crons plus a manual re-trigger are the backstop.
   */
  {
    const origin = process.env.APP_ORIGIN;
    const workerSecret = process.env.INGEST_WEBHOOK_SECRET;
    if (origin && workerSecret) {
      try {
        const fired = await triggerConnectCascade({ origin, secret: workerSecret, accountId: notify.accountId });
        if (!fired.dispatched) {
          await appendAuditLog(db, "channel_account.connect_cascade.trigger_failed", {
            tenant_id: tenantId, provider_account_id: notify.accountId, reason: fired.detail,
          }).catch(() => {});
        }
      } catch (e) {
        await appendAuditLog(db, "channel_account.connect_cascade.trigger_failed", {
          tenant_id: tenantId, provider_account_id: notify.accountId, reason: (e as Error).message.slice(0, 200),
        }).catch(() => {});
      }
    } else {
      await appendAuditLog(db, "channel_account.connect_cascade.unconfigured", {
        tenant_id: tenantId, provider_account_id: notify.accountId,
        missing: [!origin && "APP_ORIGIN", !workerSecret && "INGEST_WEBHOOK_SECRET"].filter(Boolean).join(","),
      }).catch(() => {});
    }
  }

  return NextResponse.json({ ok: true, connected: true, action: outcome.action });
}
