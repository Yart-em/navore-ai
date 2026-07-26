import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runAisBatch } from "@/lib/ais/worker";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * /api/workers/ais — the AIS position layer (SOW F4). Tracks vessels with
 * recent open-tonnage claims, persists fixes, and checks each claim against
 * the fix with routing-engine distance. Without AISSTREAM_API_KEY it answers
 * not_configured and matching falls back to ledger claims — loudly, never hidden.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await runAisBatch();
    return NextResponse.json({ status: stats.not_configured ? "not_configured" : "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET. */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "", cronSecret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await runAisBatch();
    return NextResponse.json({ status: stats.not_configured ? "not_configured" : "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
