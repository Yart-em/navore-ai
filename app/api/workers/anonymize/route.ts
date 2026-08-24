import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runAnonymizer, type AnonymizeStats } from "@/lib/pipeline/anonymize";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300; // was 60: the corpus outgrew it — resolve alone pages 4.5k aliases + 8.6k vessels before any work, and a 60 s death writes NOTHING (silent since 2026-08-06; facets froze at 424, 1,502 rows un-anonymized)

// X11.2 heartbeat projection: claimed = anonymize candidates taken this run,
// processed = rows published to the shared market plane.
const anonymizeMap = (s: AnonymizeStats) => ({ claimed: s.candidates, processed: s.published, errors: s.errors });

/**
 * /api/workers/anonymize — the only door to the shared market plane.
 * POST: manual (x-ingest-secret). GET: Vercel Cron (Authorization bearer).
 *
 * X55.6: the shared plane this feeds (market_observations /
 * market_index_snapshots) is on LIFE-SUPPORT — the level-reading consumers
 * moved to signals_models / the released `market_*` plane; the dated-series
 * consumers still here are named "repoint pending" at their call sites. This
 * cron and the anonymizer retire with the LAST consumer — do NOT switch the
 * plane off early, and add NO new consumers to it.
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
