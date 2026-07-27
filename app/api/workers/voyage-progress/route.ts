import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runVoyageProgress, type ProgressStats } from "@/lib/voyage/progress";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 60;

// X11.2 heartbeat projection: claimed = active voyages taken this run,
// processed = voyages advanced (events/projections stay in the stats blob).
const voyageProgressMap = (s: ProgressStats) => ({ claimed: s.voyages_active, processed: s.progressed, errors: s.errors });

/**
 * /api/workers/voyage-progress — X5.3 progress recompute: latest AIS fix →
 * remaining distance via routing → ETA per leg at CP speed → the four
 * watcher detectors (X5.4) + demurrage projection (X5.5, labelled).
 * POST manual (x-ingest-secret), GET Vercel Cron (CRON_SECRET).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("voyage-progress", () => runVoyageProgress(), voyageProgressMap);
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
    const stats = await withHeartbeat("voyage-progress", () => runVoyageProgress(), voyageProgressMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
