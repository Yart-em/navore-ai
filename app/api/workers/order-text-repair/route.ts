import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { repairOrderTexts } from "@/lib/mining/order-text-repair";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/order-text-repair — one-off repair lane (Artem, 2026-08-09):
 * stamp terms.source_text onto desk_evidence heard orders materialized
 * before the extractor carried the order's own words. No cron — fired by
 * ops when needed (the email-repair precedent); idempotent by construction.
 * Body: { limit?: number, since?: string (ISO floor on heard_at) }.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { limit?: number; since?: string };
  try {
    const db = supabaseAdmin();
    const stats = await repairOrderTexts(db, {
      limit: body.limit ?? 200,
      since: typeof body.since === "string" && body.since ? body.since : null,
    });
    await appendAuditLog(db, "worker:order-text-repair", { stats, since: body.since ?? null });
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
