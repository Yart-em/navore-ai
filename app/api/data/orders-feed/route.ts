import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { numberParam } from "@/lib/http-query";
import {
  ORDERS_FEED_DEFAULT_LIMIT,
  decodeOrdersCursor,
  encodeOrdersCursor,
  fetchOrdersPage,
} from "@/lib/orders/feed";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/data/orders-feed — X53, the orders feed: every order the inbox
 * brought the desk, newest first, keyset-paginated on (heard_at, id) with no
 * OFFSET (X47.0b). `?cursor=` is the opaque token from the previous page's
 * `next_cursor`; `?limit=` is clamped to the feed's bounds.
 *
 * Auth (SOW §6): Supabase JWT → RLS-scoped anon client. Tenant scoping is the
 * DATABASE's (0123 tenant_isolation); the desk scope for `private` rows is
 * the query's own clause (lib/orders/feed.ts privateScopeClause), resolved
 * from the caller's users row — never from a client-supplied id.
 *
 * Every PostgREST read throws on error inside fetchOrdersPage; this route
 * turns that into a loud 500. An empty 200 on a failed read is the defect
 * class X47.0a banned.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { data: authUser } = await auth.db.auth.getUser();
  const userId = authUser.user?.id ?? null;
  if (!userId) return NextResponse.json({ error: "invalid or expired token" }, { status: 401 });

  // The caller's OWN desk — the P&C scope key. A missing users row is a null
  // desk, which scopes private rows OUT (the safe default), never a guess.
  const { data: me, error: meErr } = await auth.db
    .from("users").select("desk_id").eq("id", userId).maybeSingle();
  if (meErr) {
    console.error(`[orders-feed] tenant=${auth.tenantId} users read failed`, meErr);
    return NextResponse.json({ error: `could not read your profile: ${meErr.message}` }, { status: 500 });
  }
  const deskId = (me?.desk_id as string | null) ?? null;

  const limit = numberParam(req.nextUrl.searchParams.get("limit"), ORDERS_FEED_DEFAULT_LIMIT);
  const rawCursor = req.nextUrl.searchParams.get("cursor");
  let cursor = null;
  if (rawCursor != null && rawCursor.trim() !== "") {
    cursor = decodeOrdersCursor(rawCursor);
    if (!cursor) return NextResponse.json({ error: "malformed cursor — pass the previous page's next_cursor verbatim" }, { status: 400 });
  }

  try {
    const page = await fetchOrdersPage(auth.db, { deskId, cursor, limit });
    return NextResponse.json({
      tenant_id: auth.tenantId,
      grain_note: "every heard/active order on the desk's ledger; stale rows shown greyed with their verdict, never filtered",
      count: page.rows.length,
      limit,
      next_cursor: page.next_cursor ? encodeOrdersCursor(page.next_cursor) : null,
      rows: page.rows,
    });
  } catch (e) {
    console.error(`[orders-feed] tenant=${auth.tenantId}`, e);
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
