import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { importPartnerBatch } from "@/lib/backfill/partner-import";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/partner-import — X36-precedent import lane for the externally
 * resolved partner list (Artem, 2026-08-10). Batched: the caller slices the
 * navore-import.json sections and POSTs {tenant_id, companies?, contacts?,
 * vessels?, links?}; company resolution is by domain per row, so batches are
 * stateless and re-fireable (dedup at every write). No cron — ops-fired.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => null)) as
    | { tenant_id?: string; companies?: never[]; contacts?: never[]; vessels?: never[]; links?: never[] }
    | null;
  if (!body?.tenant_id) return NextResponse.json({ error: "tenant_id required" }, { status: 400 });
  try {
    const db = supabaseAdmin();
    const stats = await importPartnerBatch(db, body.tenant_id, body);
    await appendAuditLog(db, "worker:partner-import", {
      tenant_id: body.tenant_id,
      batch: { companies: body.companies?.length ?? 0, contacts: body.contacts?.length ?? 0, vessels: body.vessels?.length ?? 0, links: body.links?.length ?? 0 },
      stats,
    });
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
