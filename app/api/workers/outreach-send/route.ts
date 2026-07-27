import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runOutreachSend, type SendStats } from "@/lib/outreach/send";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 60;

// X11.2 heartbeat projection: claimed = approved drafts scanned, processed =
// messages sent; per-row refusals land in errors — there is no dead-letter count.
const outreachSendMap = (s: SendStats) => ({ claimed: s.scanned, processed: s.sent, errors: s.errors });

/**
 * /api/workers/outreach-send — the only door from approved drafts to the
 * outside world (SOW F5, Phase 3 exit). Nothing sends that is not
 * status='approved' with a named approver on record.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { limit?: number };
  try {
    const stats = await withHeartbeat("outreach-send", () => runOutreachSend(Math.min(Math.max(body.limit ?? 10, 1), 25)), outreachSendMap);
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
    const stats = await withHeartbeat("outreach-send", () => runOutreachSend(10), outreachSendMap);
    return NextResponse.json({ status: stats.not_configured ? "not_configured" : "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
