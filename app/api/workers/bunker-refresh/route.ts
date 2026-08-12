import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runBunkerRefresh, type BunkerRefreshStats } from "@/lib/engine/bunker";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/workers/bunker-refresh — X46.4: the bulugo hub-price poll (every 3h).
 * Fetches the page's own JSON endpoint (/prices.json — verified 2026-08-12)
 * and APPENDS to bunker_prices; history never overwrites. The staleness rule
 * lives in the read path (lib/engine/bunker.ts bunkerQuote), so a dead feed
 * flips consumers to the labelled fallback chain — never to silence.
 */
const statsMap = (s: BunkerRefreshStats) => ({ claimed: s.ports_seen, processed: s.rows_written, errors: s.errors });

const run = () => runBunkerRefresh(supabaseAdmin());

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("bunker-refresh", run, statsMap);
    return NextResponse.json({ status: "ok", ...stats });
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
    const stats = await withHeartbeat("bunker-refresh", run, statsMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
