import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";

export const runtime = "nodejs";

/**
 * GET /api/data/updates — the proactive-updates feed (F10), newest first.
 * JWT → RLS: the database scopes rows to the caller's tenant; this route
 * never filters by a client-supplied id.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const url = new URL(req.url);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
  const unreadOnly = url.searchParams.get("unread") === "1";
  /* The rail badge needs one integer, and was being handed the whole feed —
     title, body, impact and source_refs for up to 200 rows — on every view
     switch. `head: true` sends none of it. */
  if (url.searchParams.get("count_only") === "1") {
    let c = auth.db.from("proactive_updates").select("id", { count: "exact", head: true });
    if (unreadOnly) c = c.is("read_at", null);
    const { count, error: cErr } = await c;
    if (cErr) return NextResponse.json({ error: "could not count updates" }, { status: 500 });
    // `total`, not just `count`: in the normal branch `count` means "rows
    // returned (<= limit)", and one field name promising two things is how a
    // caller ends up reporting a page size as a population.
    return NextResponse.json({ count: count ?? 0, total: count ?? 0, rows: [] });
  }

  let q = auth.db
    .from("proactive_updates")
    .select("id, desk_id, topic, event_key, title, body, severity, corroboration, relevance, impact, source_refs, created_at, read_at")
    .order("created_at", { ascending: false })
    .limit(limit);
  // NO `.select()` here: it overwrites the projection above rather than adding
  // to it, which stripped every rendered field and crashed the default view.
  if (unreadOnly) q = q.is("read_at", null);

  const { data, error } = await q;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({
    note: "informational only — actions route through the approval-gated flows",
    count: data?.length ?? 0,
    rows: data ?? [],
  });
}

/**
 * POST /api/data/updates — mark updates read: { ids: string[] }.
 * RLS restricts the update to the caller's tenant; read_at is the only
 * column a tenant can touch (policy tenant_mark_read, 0011).
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as { ids?: unknown } | null;
  const allIds = Array.isArray(body?.ids) ? body.ids.filter((i): i is string => typeof i === "string") : [];
  if (allIds.length === 0) return NextResponse.json({ error: "ids: string[] required" }, { status: 400 });
  // Cap the batch, but REJECT an over-cap request rather than silently marking
  // 200 and returning ok — a caller that thinks it read 500 must not be lied to.
  const MAX_IDS = 200;
  if (allIds.length > MAX_IDS) {
    return NextResponse.json({ error: `too many ids (${allIds.length}); max ${MAX_IDS} per request` }, { status: 400 });
  }

  // `.select("id")` so `marked` is what was AFFECTED, not what was asked for.
  // Ids already read, or outside this tenant's RLS scope, are silently no-ops,
  // and returning the request size told a caller it had read rows it had not.
  const { data: affected, error } = await auth.db
    .from("proactive_updates")
    .update({ read_at: new Date().toISOString() })
    .in("id", allIds)
    .is("read_at", null)
    .select("id");
  if (error) {
    console.error("[updates:markRead]", error);
    return NextResponse.json({ error: "could not mark those updates read" }, { status: 500 });
  }
  return NextResponse.json({ status: "ok", marked: affected?.length ?? 0, requested: allIds.length });
}
