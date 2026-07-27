import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runAnonymizer, type AnonymizeStats } from "@/lib/pipeline/anonymize";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 60;

// X11.2 heartbeat projection: claimed = anonymize candidates taken this run,
// processed = rows published to the shared market plane.
const anonymizeMap = (s: AnonymizeStats) => ({ claimed: s.candidates, processed: s.published, errors: s.errors });

/**
 * /api/workers/anonymize — the only door to the shared market plane.
 * POST: manual (x-ingest-secret). GET: Vercel Cron (Authorization bearer).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("anonymize", () => runAnonymizer(), anonymizeMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (req.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("anonymize", () => runAnonymizer(), anonymizeMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
