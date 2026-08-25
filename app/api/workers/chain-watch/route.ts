import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runChainWatch, type WatchStats } from "@/lib/watcher/run";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 60;

// X55.4: THE CRON IS DEAD — the X44 chain relay this worker resurrected is
// retired (the lane's phases no longer self-dispatch; the resolution loop
// drives them). The resurrection job moved to the loop-wake sweep's
// stalled-running resurrection (lib/copilot/loop/wake.ts). This route stays
// as the MANUAL door (the X55.2/X55.6 precedent: declared in
// UNSCHEDULED_WORKERS on the pipeline tab): a pre-retirement stranded intent
// or a quiet sweep circle can still be refired by hand.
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
