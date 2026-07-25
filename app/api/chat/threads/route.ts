import { NextRequest, NextResponse } from "next/server";
import { createThread } from "@/lib/chat/store";
import { authenticateRead } from "@/lib/read-auth";
import type { ThreadKind } from "@/lib/chat/types";

export const runtime = "nodejs";

const KINDS: ThreadKind[] = ["brief", "negotiation", "matching", "estimate", "adhoc"];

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
