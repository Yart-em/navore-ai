import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runExtractionBatch, type BatchStats } from "@/lib/pipeline/extract";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300; // the drain window needs it (X30.4); the cron's own runs stay small

// X11.2 heartbeat projection: claimed = messages taken from the extraction
// queue, processed = evidence rows written, failed = dead-lettered messages.
const extractMap = (s: BatchStats) => ({ claimed: s.claimed, processed: s.evidence_written, failed: s.dead_letters, errors: [...s.errors, ...(s.zombies_repaired ? [`zombies_repaired: ${s.zombies_repaired}`] : [])] });

/**
 * POST /api/workers/extract — Zone 2 cold-path trigger.
 * Secret-protected; designed for Vercel Cron (hourly/overnight batch per SOW §3.4)
 * and manual invocation. Small batches by design: messages that fail or exceed
 * the batch stay pending and are picked up by the next run — no message is
 * ever marked processed unless its pipeline completed.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "INGEST_WEBHOOK_SECRET not configured" }, { status: 500 });
  }
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { limit?: number; drain?: boolean };
  // X30.4 — the one-off backlog drain: a manual POST may ask for the drain
  // window explicitly. The cron's hourly budget is untouched. ~100 fits the
  // 300 s window at the pool's concurrency; a bigger ask self-heals via the
  // stale-reclaim path but blocks re-claims for an hour — don't.
  const cap = body.drain === true ? 100 : 25;
  const limit = Math.min(Math.max(body.limit ?? (body.drain ? 100 : 10), 1), cap);

  try {
    const stats = await withHeartbeat("extract", () => runExtractionBatch(limit), extractMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET. */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  }
  if (req.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const stats = await withHeartbeat("extract", () => runExtractionBatch(10), extractMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
