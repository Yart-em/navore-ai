import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runChainWatch, type WatchStats } from "@/lib/watcher/run";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 60;

// X44.13 chain resurrection — its OWN 5-minute cron (the watch batch is
// hourly, which would price a lost dispatch at up to an hour). Does nothing
// but re-fire recorded handoffs with no successor and quiet sweep circles
// with tiles remaining; a tick with nothing due writes no audit row.
const chainMap = (s: WatchStats) => ({ processed: s.warnings.length, errors: s.errors });

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const stats = await withHeartbeat("chain-watch", () => runChainWatch(), chainMap);
  return NextResponse.json({ ok: true, resurrections: stats.warnings, errors: stats.errors });
}

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization") ?? "", `Bearer ${cronSecret}`) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const stats = await withHeartbeat("chain-watch", () => runChainWatch(), chainMap);
  return NextResponse.json({ ok: true, resurrections: stats.warnings, errors: stats.errors });
}
