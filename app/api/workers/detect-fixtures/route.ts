import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runFixtureDetectionBatch, type DetectStats } from "@/lib/pipeline/detect-fixtures";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 60;

// X11.2 heartbeat projection: claimed = messages claimed for detection this
// run, processed = fixtures written, failed = dead-lettered messages.
const detectFixturesMap = (s: DetectStats) => ({ claimed: s.claimed, processed: s.fixtures_written, failed: s.dead_letters, errors: s.errors });

/**
 * POST /api/workers/detect-fixtures — fixture-detection trigger (HANDOFF §6.4).
 * Secret-protected; for Vercel Cron and manual invocation. Small batches:
 * unprocessed fixture_report candidates stay pending for the next run.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "INGEST_WEBHOOK_SECRET not configured" }, { status: 500 });
  }
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { limit?: number };
  const limit = Math.min(Math.max(body.limit ?? 5, 1), 15);

  try {
    const stats = await withHeartbeat("detect-fixtures", () => runFixtureDetectionBatch(limit), detectFixturesMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET. */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  }
  if (req.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const stats = await withHeartbeat("detect-fixtures", () => runFixtureDetectionBatch(5), detectFixturesMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
