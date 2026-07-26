import { NextRequest, NextResponse } from "next/server";
import { createThread, listThreads } from "@/lib/chat/store";
import { authenticateRead } from "@/lib/read-auth";
import type { ThreadKind } from "@/lib/chat/types";

export const runtime = "nodejs";

const KINDS: ThreadKind[] = ["brief", "negotiation", "matching", "estimate", "adhoc"];

/**
 * GET /api/chat/threads — the rail.
 *
 * Standing `ui` request: without it the thread list is empty after every reload,
 * so the surface could only ever show the turns from the session in front of it.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const p = req.nextUrl.searchParams;
  const limitRaw = Number(p.get("limit") ?? "50");
  const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 50, 1), 200);

  try {
    // Over-fetch by one to KNOW whether more exist. Comparing the returned
    // count against the limit cannot distinguish "exactly a page" from "a page
    // and more", so a tenant with exactly 3 threads asking for 3 was told its
    // list was truncated — and there is no cursor to page with, so the rail
    // reported missing threads that did not exist.
    const rows = await listThreads(auth.db, auth.tenantId, {
      limit: limit + 1,
      includeArchived: p.get("include_archived") === "true",
    });
    const truncated = rows.length > limit;
    const threads = truncated ? rows.slice(0, limit) : rows;
    return NextResponse.json({
      count: threads.length,
      truncated,
      threads,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/**
 * POST /api/chat/threads — open a thread (F12: one per vessel/negotiation/job).
 *
 * AUTH: verified Supabase JWT → RLS-scoped client (lib/read-auth.ts).
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });

  const kind = typeof body.kind === "string" ? body.kind : "adhoc";
  if (!KINDS.includes(kind as ThreadKind)) {
    return NextResponse.json({ error: `kind must be one of ${KINDS.join("|")}` }, { status: 400 });
  }

  const deskId = typeof body.desk_id === "string" ? body.desk_id : null;
  // A non-uuid reaches Postgres as a cast error and is returned verbatim in a
  // 500 — the pattern the history route's comment condemns, still live here.
  if (deskId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deskId)) {
    return NextResponse.json({ error: "desk_id must be a uuid" }, { status: 400 });
  }

  try {
    // desk_id is caller-supplied and chat_threads.desk_id references desks(id)
    // GLOBALLY, so without this an attacker could attach their thread to another
    // tenant's desk. RLS on client_profiles happens to stop the digest actually
    // leaking today, but that is one tenant-less join away from becoming a leak
    // and there is no DB constraint holding the line — so check it here.
    if (deskId) {
      const { data: desk, error: deskErr } = await auth.db
        .from("desks")
        .select("id")
        .eq("id", deskId)
        .eq("tenant_id", auth.tenantId)
        .maybeSingle();
      if (deskErr) return NextResponse.json({ error: deskErr.message }, { status: 500 });
      if (!desk) {
        return NextResponse.json({ error: "desk_id does not belong to this tenant" }, { status: 403 });
      }
    }

    const thread = await createThread(auth.db, {
      tenant_id: auth.tenantId,
      desk_id: deskId,
      title: typeof body.title === "string" ? body.title : null,
      kind: kind as ThreadKind,
      linked_refs: (body.linked_refs as Record<string, unknown>) ?? {},
    });
    return NextResponse.json({ status: "created", thread }, { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
