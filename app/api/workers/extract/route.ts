import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runExtractionBatch, type BatchStats } from "@/lib/pipeline/extract";
import { fireWorker } from "@/lib/ops/dispatch";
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
 *
 * X42.31: a drain runs TWO parallel slices by default (copilot's measured
 * peak: 2 slices ≈ 32 in-flight calls ≈ 1,800 msgs/hr; 3 slices collapses —
 * 2 is the hard cap), self-chains (depth-capped at 40) while the queue is
 * non-empty, and carries the 15 s dead-round liveness guard.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "INGEST_WEBHOOK_SECRET not configured" }, { status: 500 });
  }
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { limit?: number; drain?: boolean; tenant_id?: string; slices?: number; depth?: number; lr?: number };
  const drain = body.drain === true;
  const limit = Math.min(Math.max(body.limit ?? (drain ? 100 : 25), 1), 100);
  // X42.25(c): tenant-scoped drains (the cascade parity — the mine lane fires
  // a per-tenant extract after judging its senders)
  const tenantId = typeof body.tenant_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.tenant_id) ? body.tenant_id : undefined;

  // X42.31(b): PARALLEL DRAIN SLICES. Claims are atomic (claimMessage), so
  // concurrent slices are safe by construction; the shared AIMD budget gates
  // the actual in-flight call count. Copilot's measured curve (2026-08-07):
  // 1 slice ≈ 1,100 msgs/hr, 2 slices ≈ 1,800 (PEAK), 3 slices ≈ collapse —
  // the default is 2 and 2 is the hard cap, never "one more for luck".
  const slices = drain ? Math.min(Math.max(body.slices ?? 2, 1), 2) : 1;
  const depth = typeof body.depth === "number" && body.depth >= 0 ? Math.floor(body.depth) : 0;
  // X42.31(c) backoff: consecutive liveness restarts ride the link, and each
  // restart waits exponentially before re-firing — the 13:43 crash-loop
  // re-fired INSTANTLY (4+ runs/s) until the depth cap starved the drain to
  // total silence. A restart chain now costs 2^n seconds per link, cap 60 s.
  const lr = typeof body.lr === "number" && body.lr >= 0 ? Math.floor(body.lr) : 0;
  const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;
  // X42.31(c): the chain fires the next slice when the queue isn't empty
  // (cascade doctrine: an awaited fetch that TIMES OUT is a confirmed
  // dispatch — the next slice runs untethered; fire-and-forget void fetches
  // die with the frozen instance, so the dispatch is AWAITED).
  const fireNext = async (reason: string, opts?: { liveness?: boolean }) => {
    if (!drain || depth >= 40) return null;
    const nextLr = opts?.liveness ? lr + 1 : 0;
    if (opts?.liveness) {
      // back off BEFORE dispatching — the crashing instance pays the wait,
      // the chain never bursts
      const waitMs = Math.min(1000 * 2 ** Math.min(lr, 6), 60_000) + Math.floor(Math.random() * 500);
      await new Promise((r) => setTimeout(r, waitMs));
    }
    const link = { limit, drain: true, slices, depth: depth + 1, lr: nextLr, ...(tenantId ? { tenant_id: tenantId } : {}) };
    let detail = "dispatch confirmed by timeout — the next slice runs untethered";
    try {
      const res = await fetch(`${origin}/api/workers/extract`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": secret },
        body: JSON.stringify(link),
        signal: AbortSignal.timeout(15_000),
      });
      detail = `http ${res.status}`;
    } catch (e) {
      if (!/abort|timeout/i.test((e as Error).name + " " + (e as Error).message)) {
        return { chained: null, chain_error: (e as Error).message.slice(0, 200) };
      }
    }
    return { chained: `depth ${depth + 1} dispatched (${reason}; ${detail})` };
  };

  try {
    let livenessRestart = false;
    const stats = await withHeartbeat("extract", async () => {
      const run = () => runExtractionBatch(limit, {
        ...(drain ? { loop: true, deadlineMs: 240_000, livenessMs: 15_000 } : {}),
        ...(tenantId ? { tenantId } : {}),
      });
      if (slices === 1) return run();
      const parts = await Promise.all(Array.from({ length: slices }, run));
      // merge: numerics sum, errors concatenate (capped), queue_empty only
      // when EVERY slice drained — one starving slice is not an empty queue
      const merged = parts[0];
      for (const p of parts.slice(1)) {
        for (const [k, v] of Object.entries(p)) {
          if (typeof v === "number") (merged as unknown as Record<string, number>)[k] = ((merged as unknown as Record<string, number>)[k] ?? 0) + v;
        }
        merged.errors.push(...p.errors);
        merged.queue_empty = merged.queue_empty === true && p.queue_empty === true;
        merged.scan_exhausted = merged.scan_exhausted === true && p.scan_exhausted === true;
        merged.held_rows_total = Math.max(merged.held_rows_total ?? 0, p.held_rows_total ?? 0);
      }
      merged.errors = merged.errors.slice(0, 50);
      return merged;
    }, extractMap).catch((e: unknown) => {
      // X42.31(c): the dead-round guard fired — rechain IMMEDIATELY instead of
      // returning a burned slice. The next invocation starts fresh.
      if (drain && /liveness:/.test((e as Error).message)) { livenessRestart = true; return null; }
      throw e;
    });
    if (livenessRestart || stats === null) {
      const chained = await fireNext("liveness restart", { liveness: true });
      return NextResponse.json({ status: "liveness_restart", depth, lr: lr + 1, chained });
    }
    const chained = stats.queue_empty === true ? null : await fireNext("queue not empty");
    // X42.35(c): a run that CLAIMED work fires the graph writer itself — the
    // */15 cron stays as the safety net, the steady state is chained. A
    // zero-claim run fires nothing.
    const graphUpdate = stats.claimed > 0
      ? await fireWorker(origin, secret, "/api/workers/graph-update", {})
      : null;
    return NextResponse.json({ status: "ok", slices, depth, ...stats, ...(chained ? chained : {}), ...(graphUpdate ? { graph_update: graphUpdate } : {}) });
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
    // X28.5 keep-up: loop until the eligible queue is empty, inside the
    // budget; X42.31(c): the dead-round guard rides it too.
    //
    // VOLUME PER INVOCATION (Artem, 2026-08-08 — "more input per cron, not
    // more crons"): the limit is the PAGE cap, not a work target — pageSize =
    // max(limit*2,10) and loop mode claims the page. At 25 the invocation
    // could never take more than 50 rows however much of its 240 s budget
    // remained (measured: 14:23Z run spent 290 s on exactly 50). 200 lets the
    // DEADLINE be the only limiter; a fast page then flows straight into the
    // next one instead of ending the round early.
    // The liveness budget MUST scale with the page: 15 s was sized for a
    // 50-row page (limit 25). At limit 200 the page is 400 rows and its
    // fetch+claim phase legitimately exceeds 15 s, so every run threw
    // (measured 2026-08-08 17:15-17:45Z: 7 consecutive liveness throws, zero
    // evidence). 100 → a 200-row page, with 45 s to prove itself alive — the
    // guard still kills a genuinely dead cold start, never a working one.
    const stats = await withHeartbeat("extract", () => runExtractionBatch(100, { loop: true, deadlineMs: 240_000, livenessMs: 45_000 }), extractMap);
    // X42.35(c): the cron run chains too — claimed work fires the graph writer now
    const ingestSecret = process.env.INGEST_WEBHOOK_SECRET;
    const graphUpdate = stats.claimed > 0 && ingestSecret
      ? await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, ingestSecret, "/api/workers/graph-update", {})
      : null;
    return NextResponse.json({ status: "ok", ...stats, ...(graphUpdate ? { graph_update: graphUpdate } : {}) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
