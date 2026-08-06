import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { extractThreadNow } from "@/lib/pipeline/extract";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 120;

const Body = z.object({
  tenant_id: z.string().uuid(),
  thread_ref: z.string().min(1),
  limit: z.number().int().min(1).max(50).optional(),
});

/**
 * /api/workers/extract-thread — the X42.24(c) hot path's worker half: one
 * thread's unprocessed inbound messages through the real claim→extract path
 * NOW (the X42.17 extractThreadNow — desk-explicit spend, the X28.5 gate
 * bypassed by design). Fired by the ingest edge when a live email lands on
 * an ACTIVE thread; also directly fireable (MCP lane_trigger covers it).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "tenant_id + thread_ref required" }, { status: 400 });

  try {
    const stats = await withHeartbeat(
      "extract-thread",
      () => extractThreadNow(supabaseAdmin(), parsed.data.tenant_id, parsed.data.thread_ref, parsed.data.limit ?? 25),
      (s) => ({ processed: s.evidence_written, failed: s.errors.length ? 1 : 0, errors: s.errors.slice(0, 10) }),
    );
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
