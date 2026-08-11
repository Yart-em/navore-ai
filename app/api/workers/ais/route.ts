import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { runAisBatch, type AisStats } from "@/lib/ais/worker";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 120;

// X11.2 heartbeat projection: claimed = IMOs tracked this run, processed =
// position fixes persisted; contradicts is a finding, not a failure.
const aisMap = (s: AisStats) => ({ claimed: s.imos_tracked, processed: s.fixes, errors: s.errors });

/**
 * /api/workers/ais — the AIS position layer (SOW F4). Tracks vessels with
 * recent open-tonnage claims, persists fixes, and checks each claim against
 * the fix with routing-engine distance. Without AISSTREAM_API_KEY it answers
 * not_configured and matching falls back to ledger claims — loudly, never hidden.
 *
 * X42.35(d): POST {imos: [...]} polls EXACTLY that fleet — the lane's price
 * phase fires it with the run's candidate imos, so the verifier's freshest
 * fixes land on the hulls a run is pricing, not on the 9/29/49 clock's
 * claim-derived union (the cron keeps that mode).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const Body = z.object({ imos: z.array(z.number().int().positive()).min(1).max(500).optional() });
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });
  try {
    const stats = await withHeartbeat("ais", () => runAisBatch(undefined, 200, parsed.data.imos?.length ? { imos: parsed.data.imos } : {}), aisMap);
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
    const stats = await withHeartbeat("ais", () => runAisBatch(), aisMap);
    return NextResponse.json({ status: stats.not_configured ? "not_configured" : "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
