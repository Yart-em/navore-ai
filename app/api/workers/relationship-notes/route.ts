import { NextRequest, NextResponse } from "next/server";
import { runRelationshipNotes } from "@/lib/negotiation/relationship";
import { secretEquals } from "@/lib/secret-compare";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/workers/relationship-notes — recompute behavioural leverage (SOW F5).
 * POST: manual (x-ingest-secret). GET: Vercel Cron (Authorization bearer).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (!secretEquals(req.headers.get("x-ingest-secret") ?? "", secret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json({ status: "ok", ...(await runRelationshipNotes()) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (!secretEquals(req.headers.get("authorization") ?? "", `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json({ status: "ok", ...(await runRelationshipNotes()) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
