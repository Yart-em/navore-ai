import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runSanctionsBatch, type SanctionsStats } from "@/lib/sanctions/screen";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 60;

// X11.2 heartbeat projection: claimed = due entities scanned, processed =
// entities screened; flagged/review are screening outcomes, not failures.
const sanctionsMap = (s: SanctionsStats) => ({ claimed: s.scanned, processed: s.screened, errors: s.errors });

/**
 * /api/workers/sanctions — OpenSanctions screening worker (SOW F4/F5).
 * Screening is mandatory before outreach; this is what keeps it current.
 * Fail-closed: without OPENSANCTIONS_API_KEY the batch stops and says so —
 * never a false clear.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { limit?: number };
  const limit = Math.min(Math.max(body.limit ?? 20, 1), 50);
  try {
    const stats = await withHeartbeat("sanctions", () => runSanctionsBatch(limit), sanctionsMap);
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
    const stats = await withHeartbeat("sanctions", () => runSanctionsBatch(20), sanctionsMap);
    return NextResponse.json({ status: stats.not_configured ? "not_configured" : "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
