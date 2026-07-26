import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { groupThreads } from "@/lib/inbox/unified";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/data/inbox — the Unified Inbox (SOW F12): comms threads with
 * channels merged, unread badges, and the Unassigned lane. JWT → RLS (the
 * tenant comes from the verified token; every row is scoped by policy).
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const limit = Math.min(Number(req.nextUrl.searchParams.get("limit") ?? 500), 2000);
  const { data, error } = await auth.db
    .from("messages")
    .select("id, channel, thread_ref, received_at, direction, is_own_origin")
    .order("received_at", { ascending: false })
    .limit(limit);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const { threads, unassigned } = groupThreads(
    (data ?? []).map((m) => ({ ...(m as Record<string, unknown>), read_at: null })) as never,
  );
  return NextResponse.json({
    grain_note: "channels merged per thread; unread = inbound messages (read markers land with F12 read state)",
    threads,
    unassigned,
  });
}
