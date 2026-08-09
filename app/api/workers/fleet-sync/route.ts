import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { syncCompanyFleet } from "@/lib/discovery/fleet-sync";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/fleet-sync — X45: enumerate one company's registry-plane
 * fleet from the local ownership directory and land it (stubs + ownership
 * rows + fleet_size). Triggers (X45.4, no cron): the counterparty-resolve
 * role verdict fires this in-process; this route is the ops/desk door and
 * the QA harness. Body: { tenant_id: string, company_id: string }.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { tenant_id?: string; company_id?: string };
  if (!body.tenant_id || !body.company_id) {
    return NextResponse.json({ error: "tenant_id and company_id required" }, { status: 400 });
  }
  try {
    const db = supabaseAdmin();
    const stats = await syncCompanyFleet(db, body.tenant_id, body.company_id);
    await appendAuditLog(db, "worker:fleet-sync", { tenant_id: body.tenant_id, stats });
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
