import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

export const runtime = "nodejs";
export const maxDuration = 30;

const Body = z.object({
  outreach_id: z.string().uuid(),
  user_id: z.string().uuid(), // the human gate — recorded, per SOW F5
});

/**
 * POST /api/outreach/approve — the human gate (SOW F5 draft-first). Approving
 * flips a proposed draft to approved; the actual send is a separate worker
 * step that only ever touches approved rows. The approver is recorded — every
 * outbound message has a named human behind it.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "outreach_id + user_id required" }, { status: 400 });
  }

  const db = supabaseAdmin();
  const { data, error } = await db
    .from("outreach_log")
    // 0064: approved_at is what the flows funnel dates stage 7 from — the
    // audit row's tenant_id is NULL by design and useless for that
    .update({ status: "approved", approved_by: parsed.data.user_id, approved_at: new Date().toISOString() })
    .eq("id", parsed.data.outreach_id)
    .eq("status", "proposed")
    .select("id, status, approved_by");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data?.length) {
    return NextResponse.json({ error: "no proposed outreach with that id" }, { status: 404 });
  }

  await appendAuditLog(db, "outreach:approve", parsed.data);
  return NextResponse.json({ status: "ok", outreach: data[0], note: "approved — a send worker only touches approved rows" });
}
