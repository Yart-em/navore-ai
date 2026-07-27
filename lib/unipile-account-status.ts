import { NextRequest, NextResponse } from "next/server";
import type { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { authorizeIngest } from "@/lib/secret-compare";
import { parseAccountStatus, decideAccountStatusWrite } from "@/lib/unipile-events";

/**
 * The account-status webhook handler, with its database INJECTED.
 *
 * It lives here rather than in the route file for two reasons: a Next.js route
 * module may only export the HTTP verbs plus a fixed set of config names, and
 * a handler that takes its client as an argument can actually be run by a test.
 *
 * That second reason is the whole point. `decideAccountStatusWrite` being pure
 * made the DECISION unbreakable, and an audit then showed the evadable surface
 * had merely moved to the code around it. Every one of these was green, because
 * nothing executed the handler past `authorizeIngest`:
 *
 *   - subvert the decision's INPUT:
 *       decideAccountStatusWrite({ status: account.status === "revoked" ? "active" : account.status }, ev)
 *   - drop the `.neq("status", "revoked")` check-then-act guard
 *   - write a hardcoded `.update({ status: "active" })` instead of `decision.to`
 *   - delete the `return` inside the ack branch
 *   - drop `.eq("provider", …)` or `.eq("provider_account_id", …)` from the lookup
 *   - COMMENT OUT `.eq("tenant_id", account.tenant_id)`, which walks straight
 *     past the source-text assertion that pinned that exact line
 *
 * Three of them reassemble the round-6 CRITICAL verbatim: our own Disconnect
 * makes Unipile post DELETED, which remaps to `needs_reconnect`, and the
 * mailbox the desk deliberately removed starts being read again.
 */

/** Every outcome answers identically: a distinguishable reply is an oracle over
 *  other desks' account ids for anyone holding the query token. The distinctions
 *  live in the audit log. */
const ACK = { ok: true } as const;

export async function handleAccountStatus(
  req: NextRequest,
  /*
   * A FACTORY, not a client. The client must not be built until the caller has
   * been authorised and the body has parsed — an unauthenticated request must
   * not be able to make us construct a service-role client, and the original
   * route called supabaseAdmin() only after both checks. Taking an already-built
   * client would have quietly moved that construction ahead of the auth gate.
   */
  getDb: () => ReturnType<typeof supabaseAdmin>,
) {
  const auth = authorizeIngest(
    req.headers.get("x-ingest-secret"),
    req.nextUrl.searchParams.get("t"),
  );
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const ev = parseAccountStatus(await req.json().catch(() => null));
  if (!ev) return NextResponse.json({ error: "no account id" }, { status: 400 });

  const db = getDb();

  // Only accounts we already know. This endpoint can DISABLE a mailbox, so an
  // unknown id must be a no-op rather than an insert — and the token lives in
  // request logs, which is exactly why that matters.
  const { data: account, error: readErr } = await db
    .from("channel_accounts")
    .select("id, tenant_id, status")
    .eq("provider", "unipile")
    .eq("provider_account_id", ev.accountId)
    .maybeSingle();
  if (readErr) return NextResponse.json({ error: "lookup failed" }, { status: 500 });
  if (!account) {
    /*
     * 200, not 404. A status event about an account we do not track is received
     * and ignored, not malformed — and a webhook receiver's 4xx is a signal to
     * the vendor that the request was wrong. Unipile disables endpoints that
     * keep failing, and until a mailbox is connected EVERY delivery here is for
     * an unknown account, so a 404 would switch the feed off exactly when it is
     * about to start mattering. Same shape as the tracking endpoint.
     *
     * Still no insert: this route may only ever narrow an existing row.
     */
    await appendAuditLog(db, "channel_account.status_unknown_account", {
      provider_account_id: ev.accountId,
      raw_status: ev.rawStatus,
    }).catch(() => {});
    return NextResponse.json(ACK);
  }

  /*
   * ONE decision, then dispatch. The freeze, the unknown-status no-op and the
   * no-change case were three inline `if` blocks here, each ending in its own
   * `return NextResponse.json(ACK)`. Deleting any one of those returns left the
   * guard's text intact and dropped the row through to the update below — and
   * the source-text tests that watched this block could not tell.
   *
   * See decideAccountStatusWrite for why `revoked` is terminal to this feed.
   */
  const decision = decideAccountStatusWrite(account, ev);
  if (decision.action === "ack") {
    const event = {
      unknown_status: "channel_account.status_unknown",
      no_change: null,
      frozen_revoked: "channel_account.status_ignored_revoked",
    }[decision.reason];
    if (event) {
      await appendAuditLog(db, event, {
        tenant_id: account.tenant_id,
        provider_account_id: ev.accountId,
        raw_status: ev.rawStatus,
        current_status: account.status,
      }).catch(() => {});
    }
    return NextResponse.json(ACK);
  }

  const { error } = await db
    .from("channel_accounts")
    .update({ status: decision.to })
    .eq("id", account.id)
    .eq("tenant_id", account.tenant_id)
    // The freeze above reads a SNAPSHOT; without this the decision and the
    // write are check-then-act. A Disconnect committing between them let an
    // in-flight vendor delivery un-revoke the mailbox the desk had just
    // removed — the same outcome the freeze exists to prevent, reached by
    // timing instead of by vocabulary.
    .neq("status", "revoked");
  if (error) return NextResponse.json({ error: "update failed" }, { status: 500 });

  await appendAuditLog(db, `channel_account.status_${ev.status}`, {
    tenant_id: account.tenant_id,
    provider_account_id: ev.accountId,
    from: account.status,
    to: ev.status,
    raw_status: ev.rawStatus,
  }).catch(() => {});

  return NextResponse.json(ACK);
}
