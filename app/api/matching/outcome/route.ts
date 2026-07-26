import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

export const runtime = "nodejs";
export const maxDuration = 30;

const Body = z.object({
  candidate_id: z.string().uuid(),
  outcome: z.enum(["pursued", "ignored", "fixed"]),
  user_id: z.string().uuid().optional(),
});

/**
 * POST /api/matching/outcome — the desk's verdict on a proposed candidate
 * (SOW F4: "precision against reality is the metric that matters"). Every
 * proposed candidate eventually carries pursued / ignored / fixed; matching
 * quality is measured from this field, never from model confidence.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "candidate_id + outcome (pursued|ignored|fixed) required" }, { status: 400 });
  }

  const db = supabaseAdmin();
  const { data, error } = await db
    .from("matching_candidates")
    .update({ outcome: parsed.data.outcome, outcome_at: new Date().toISOString(), outcome_by: parsed.data.user_id ?? null })
    .eq("id", parsed.data.candidate_id)
    .eq("outcome", "proposed") // outcomes are decided once; re-decision needs a new run
    .select("id, tenant_id, name, outcome");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data?.length) {
    return NextResponse.json({ error: "candidate not found or already decided" }, { status: 404 });
  }

  await appendAuditLog(db, "matching:outcome", parsed.data);
  return NextResponse.json({ status: "ok", candidate: data[0] });
}
