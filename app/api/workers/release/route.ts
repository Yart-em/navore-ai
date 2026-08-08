import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runReleaseWorker, type ReleaseStats } from "@/lib/market/release";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300; // was 60: the corpus outgrew it — resolve alone pages 4.5k aliases + 8.6k vessels before any work, and a 60 s death writes NOTHING (silent since 2026-08-06; facets froze at 424, 1,502 rows un-anonymized)

// X11.2 heartbeat projection: claimed = candidate rows scanned across
// evidence/fixtures/rounds, processed = rows released into the market plane.
const releaseMap = (s: ReleaseStats) => ({ claimed: s.evidence_scanned + s.fixtures_scanned + s.rounds_scanned, processed: s.released, errors: s.errors });

/**
 * POST /api/workers/release (manual, secret-gated) · GET (Vercel Cron).
 * The embargo ladder, executed: private-plane rows past their embargo move
 * into the market plane — contributor identity stripped, event-time clock,
 * 15-minute release buckets (Market-Execution-SOW X1.1).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("release", () => runReleaseWorker(), releaseMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (req.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("release", () => runReleaseWorker(), releaseMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
