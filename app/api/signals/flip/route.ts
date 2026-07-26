import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { runBacktestEval } from "@/lib/signals/backtest";

export const runtime = "nodejs";
export const maxDuration = 60;

/** /api/signals/flip — flip-condition registration (SOW F7). */
const FlipBody = z.object({
  tenant_id: z.string().uuid(),
  desk_id: z.string().uuid().optional(),
  kind: z.enum(["ratio_cross", "threshold_cross"]),
  params: z.record(z.string(), z.unknown()),
});

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = FlipBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "tenant_id + kind + params required" }, { status: 400 });
  const db = supabaseAdmin();
  const { data, error } = await db.from("flip_conditions").insert(parsed.data).select("id").single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await appendAuditLog(db, "signals:flip-register", parsed.data);
  return NextResponse.json({ status: "ok", id: data.id, note: "registered — the proactive watcher evaluates active flips each cycle" });
}

export async function GET(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const tenantId = req.nextUrl.searchParams.get("tenant_id");
  if (!tenantId) return NextResponse.json({ error: "tenant_id required" }, { status: 400 });
  const db = supabaseAdmin();
  const { data, error } = await db.from("flip_conditions").select("*").eq("tenant_id", tenantId).order("created_at", { ascending: false }).limit(100);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ flips: data ?? [] });
}
