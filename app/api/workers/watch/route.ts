import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runWatchBatch, type WatchStats } from "@/lib/watcher/run";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * F10 proactive watcher trigger. Same auth contract as the other workers:
 * POST for manual runs (x-ingest-secret), GET for Vercel Cron (CRON_SECRET).
 * The watcher itself is deterministic code — no LLM call anywhere in the run.
 */
// X11.2 heartbeat projection: the watcher has no claim queue (claimed/failed
// stay null, never 0); its work items are the detected events.
const watchMap = (s: WatchStats) => ({ processed: s.events_detected, errors: s.errors });

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "INGEST_WEBHOOK_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("watch", () => runWatchBatch(), watchMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET. */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (req.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("watch", () => runWatchBatch(), watchMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
