import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runExtractionBatch, type BatchStats } from "@/lib/pipeline/extract";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300; // the keep-up loop needs it (X28.5): the run pages until the eligible queue is empty, inside a 240 s budget

// X11.2 heartbeat projection: claimed = messages taken from the extraction
// queue, processed = evidence rows written, failed = dead-lettered messages.
// X42.25(b): the held population rides the heartbeat — a starved lane must
// never read as an empty one on the dashboard.
const extractMap = (s: BatchStats) => ({
  claimed: s.claimed,
  processed: s.evidence_written,
  failed: s.dead_letters,
  errors: [
    ...s.errors,
    ...(s.zombies_repaired ? [`zombies_repaired: ${s.zombies_repaired}`] : []),
    ...((s.held_rows_total ?? 0) > 0 ? [`held_unmined_total: ${s.held_rows_total} — starved by mining, NOT an empty queue (X42.25b)`] : []),
  ],
});

/**
 * POST /api/workers/extract — Zone 2 cold-path trigger.
 * Secret-protected; designed for Vercel Cron (hourly/overnight batch per SOW §3.4)
 * and manual invocation. Small batches by design: messages that fail or exceed
 * the batch stay pending and are picked up by the next run — no message is
 * ever marked processed unless its pipeline completed.
 *
 * X28.5: the 10-messages-per-hour constant is dead (a leftover cost throttle,
 * not a sized decision). `drain` and the hourly cron LOOP until the eligible
 * queue is empty, inside a 240 s budget (of the 300 s maxDuration — a
 * just-started concurrency chunk can overrun by one LLM call, and the buffer
 * is what keeps that under 300). Admission is gated by sender resolution at
 * claim time, before any model call (lib/pipeline/extract-admission.ts).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "INGEST_WEBHOOK_SECRET not configured" }, { status: 500 });
  }
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { limit?: number; drain?: boolean; tenant_id?: string };
  const drain = body.drain === true;
  const limit = Math.min(Math.max(body.limit ?? (drain ? 100 : 25), 1), 100);
  // X42.25(c): tenant-scoped drains (the cascade parity — the mine lane fires
  // a per-tenant extract after judging its senders)
  const tenantId = typeof body.tenant_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.tenant_id) ? body.tenant_id : undefined;

  try {
    const stats = await withHeartbeat("extract", () => runExtractionBatch(limit, { ...(drain ? { loop: true, deadlineMs: 240_000 } : {}), ...(tenantId ? { tenantId } : {}) }), extractMap);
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
    // X28.5 keep-up: loop until the eligible queue is empty, inside the budget.
    const stats = await withHeartbeat("extract", () => runExtractionBatch(25, { loop: true, deadlineMs: 240_000 }), extractMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
