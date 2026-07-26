import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { deleteUnipileAccount, revokeAccount } from "@/lib/unipile-connect";

export const runtime = "nodejs";

/**
 * GET /api/accounts — the caller's connected channels, with enough signal to
 * answer "is data actually arriving?" without opening the database.
 *
 * JWT → RLS: `channel_accounts` carries a tenant-scoped select policy (0028)
 * and `messages` is tenant-isolated, so scoping is the database's job, not a
 * filter this route could forget.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { data: accounts, error } = await auth.db
    .from("channel_accounts")
    .select("id, provider, channel, provider_account_id, status, connected_at, identity")
    .order("connected_at", { ascending: false });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  /*
   * ONE tenant-wide figure, not a per-channel or per-account breakdown.
   *
   * `messages` has no account column, and its channel is re-derived per event
   * by `lib/unipile.ts:detectChannel`, which defaults to "email" — so a
   * per-channel count reads zero for a WhatsApp mailbox that is ingesting
   * perfectly, and two mailboxes on one channel each display the other's
   * traffic. Both turn "we cannot tell per account" into "this one is broken"
   * or "this one is fine". A single honest number does neither.
   *
   * `null` is not `0`: a failed or timed-out count must render as "unknown",
   * never as a plausible empty board. `messages` is partitioned with no index
   * on `channel`, so an exact count is exactly the query that times out.
   */
  const [{ count, error: countErr }, { data: latest, error: latestErr }] = await Promise.all([
    auth.db.from("messages").select("id", { count: "exact", head: true }),
    auth.db
      .from("messages")
      .select("received_at")
      .order("received_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  return NextResponse.json({
    accounts: accounts ?? [],
    traffic: {
      messages: countErr ? null : (count ?? 0),
      last_received_at: latestErr ? null : (latest?.received_at ?? null),
      unavailable: Boolean(countErr || latestErr),
      scope: "tenant",
    },
  });
}

/**
 * DELETE /api/accounts?id=<uuid> — disconnect.
 *
 * Marks the row revoked rather than deleting it: `messages` and every downstream
 * evidence row were resolved through this account, and removing it would orphan
 * the provenance chain the whole ledger depends on.
 *
 * Service role, not RLS: 0028 revokes tenant DML on this table, because a
 * tenant-writable `channel_accounts` lets one desk pre-claim the account id
 * another desk is about to connect and inherit its inbound mail. The tenant
 * filter is therefore EXPLICIT, inside `revokeAccount`, and is not optional.
 *
 * Unipile is told too. Revoking only our row leaves the vendor delivering: the
 * webhook still arrives, the verbatim body is still copied to R2 before the
 * account is checked, and the broker is still billed for a mailbox they believe
 * they detached.
 */
export async function DELETE(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  let row: { id: string; provider_account_id?: string } | null;
  try {
    row = await revokeAccount(supabaseAdmin(), id, auth.tenantId);
  } catch {
    // Generic, like the callback: a Postgres message names constraints and
    // columns, and there is nothing the caller can do with either.
    return NextResponse.json({ error: "could not disconnect" }, { status: 500 });
  }
  if (!row) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Best effort, and reported honestly: our side is revoked either way, and the
  // user should know if the provider is still holding the connection open.
  const detached = row.provider_account_id
    ? await deleteUnipileAccount(row.provider_account_id)
    : false;

  return NextResponse.json({ ok: true, id: row.id, provider_detached: detached });
}
