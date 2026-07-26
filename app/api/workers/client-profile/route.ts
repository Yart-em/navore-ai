import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runClientProfileDerivation } from "@/lib/pipeline/client-profile";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/workers/client-profile — F9 nightly derivation.
 * POST: manual (x-ingest-secret). GET: Vercel Cron (Authorization bearer).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return NextResponse.json({ status: "ok", ...(await runClientProfileDerivation()) });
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
    return NextResponse.json({ status: "ok", ...(await runClientProfileDerivation()) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
