import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runClientProfileDerivation } from "@/lib/pipeline/client-profile";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/workers/client-profile — F9 nightly derivation (X42.19d: cron-fired
 * since 2026-08-06; the copilot capability's derive-on-first-read covers a
 * desk whose row is missing TODAY). The heartbeat is what lets /ops see it —
 * an unwatched cron is a silent one.
 * POST: manual (x-ingest-secret). GET: Vercel Cron (Authorization bearer).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("client-profile", () => runClientProfileDerivation(), (s) => ({
      processed: s.desks_written,
      failed: s.errors.length > 0 ? s.errors.length : 0,
      errors: s.errors.slice(0, 10),
    }));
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
    const stats = await withHeartbeat("client-profile", () => runClientProfileDerivation(), (s) => ({
      processed: s.desks_written,
      failed: s.errors.length > 0 ? s.errors.length : 0,
      errors: s.errors.slice(0, 10),
    }));
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
