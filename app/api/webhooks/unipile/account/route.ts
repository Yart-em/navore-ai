import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { authorizeIngest } from "@/lib/secret-compare";
import { parseAccountStatus } from "@/lib/unipile-events";

export const runtime = "nodejs";

/**
 * POST /api/webhooks/unipile/account — Unipile's "Account · status update" feed.
 *
 * Answers the question nothing else in the product can: did a broker's mailbox
 * quietly die? An expired Google token looks exactly like a slow week — the only
 * symptom is a traffic counter that stops moving, and nobody watches a number
 * for absence.
 *
 * Deliberately NOT pointed at /api/ingest/unipile: that endpoint turns whatever
 * it receives into a `messages` row, and a status event has no id and no body,
 * so it would write an empty-bodied row that the extraction cron then pays a
 * model call to read.
 *
 * Same auth as ingest, and for the same reason — Unipile's webhook UI accepts a
 * URL and no custom headers, so the token rides in `?t=`.
 */
/*
 * ONE response for every outcome.
 *
 * The route used to answer "unknown account" / "unrecognised status" / a status
 * transition distinguishably, which let a token holder confirm any candidate
 * `provider_account_id` by watching which reply came back — while the comment a
 * few lines down argued that an unknown id must be a no-op *because* the token
 * lives in request logs. The distinctions live in the audit log, where a desk
 * can read them and a stranger cannot.
 */
const ACK = { ok: true } as const;

export async function POST(req: NextRequest) {
  const auth = authorizeIngest(
    req.headers.get("x-ingest-secret"),
    req.nextUrl.searchParams.get("t"),
  );
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const ev = parseAccountStatus(await req.json().catch(() => null));
  if (!ev) return NextResponse.json({ error: "no account id" }, { status: 400 });

  const db = supabaseAdmin();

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

  if (!ev.status) {
    /*
     * An unrecognised status changes NOTHING. Guessing here would make this a
     * remote kill switch: one unexpected string and a working desk stops
     * ingesting with no explanation. The value is recorded instead, so the gap
     * in our vocabulary is visible rather than inferred from silence.
     */
    await appendAuditLog(db, "channel_account.status_unknown", {
      tenant_id: account.tenant_id,
      provider_account_id: ev.accountId,
      raw_status: ev.rawStatus,
      current_status: account.status,
    }).catch(() => {});
    return NextResponse.json(ACK);
  }

  if (ev.status === account.status) return NextResponse.json(ACK);

  /*
   * A revoked row is FROZEN to this feed — for ANY incoming status, not just
   * `active`.
   *
   * The guard used to read `&& ev.status === "active"`, which was correct only
   * while a vendor could say `revoked`. Once DELETED/REMOVED/DISCONNECTED were
   * remapped to `needs_reconnect` (so a phone going offline could not switch a
   * desk off), that same remap became the way THROUGH this guard — and the
   * likeliest trigger was our own disconnect: pressing Disconnect calls
   * Unipile's DELETE, Unipile then posts `DELETED`, and the row we had just
   * revoked flipped to `needs_reconnect`. From there `lib/ingest/store.ts`
   * attributes its mail again, extraction pays model calls on it, and the page
   * raises a permanent alert for a mailbox the desk deliberately removed.
   *
   * Fixing one half of a kill switch moved it rather than closing it. Only a
   * human takes a row out of `revoked`, and only through /connect where a nonce
   * authorises it.
   */
  if (account.status === "revoked") {
    await appendAuditLog(db, "channel_account.status_ignored_revoked", {
      tenant_id: account.tenant_id,
      provider_account_id: ev.accountId,
      raw_status: ev.rawStatus,
    }).catch(() => {});
    return NextResponse.json(ACK);
  }

  const { error } = await db
    .from("channel_accounts")
    .update({ status: ev.status })
    .eq("id", account.id)
    .eq("tenant_id", account.tenant_id);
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
