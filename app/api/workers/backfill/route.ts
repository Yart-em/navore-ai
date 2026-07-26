import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { BackfillNotConfigured, runBackfill } from "@/lib/backfill/unipile-history";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * POST /api/workers/backfill — retrospective backfill on connect (SOW Phase 1
 * exit criterion). Pages Unipile history for one channel account through the
 * SAME ingest path as the live webhook — a backfill and a live delivery can
 * never double-write, and a re-run is free.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const Body = z.object({
    account_id: z.string().min(1),
    since_days: z.number().min(1).max(730).optional(),
    max_pages: z.number().min(1).max(200).optional(),
  });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "account_id required" }, { status: 400 });

  try {
    const stats = await runBackfill(parsed.data.account_id, {
      sinceDays: parsed.data.since_days,
      maxPages: parsed.data.max_pages,
    });
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    if (e instanceof BackfillNotConfigured) {
      return NextResponse.json({ error: e.message, type: e.name }, { status: 500 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
