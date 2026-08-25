import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { runWakeSweep, type WakeSweepStats } from "@/lib/copilot/loop/wake";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/workers/loop-wake — X51.2: THE WAKE DISPATCHER.
 *
 * Two doors into the same sweep, because a parked loop waits on one of two
 * things:
 *
 *   GET  (cron, every 5 min) — TIMER wakes. Parked loops whose `wake_at` has
 *        come round: "re-check the history walk in 40 min".
 *   POST {event, ref?}       — EVENT wakes. A worker that has finished work a
 *        loop is waiting on posts its event; every loop parked on that event
 *        (optionally narrowed by ref) wakes. This is X50.2's mechanism doing
 *        its real job — the events that demote hourly crons also un-park
 *        reasoning, so an hours-long wait ends when the work lands rather
 *        than when a clock ticks.
 *
 * A tick with nothing due does nothing and writes no noise. The sweep flips
 * each loop to `running` BEFORE dispatching, so two dispatcher passes cannot
 * race the same run; a failed dispatch is put back on a one-minute timer
 * rather than lost. X55.4: the same pass also resurrects a `running` loop
 * whose last hop ended >STALE_RUNNING_MS ago — the platform-kill-mid-hop
 * case, which is what the retired chain-watch cron used to cover for the
 * chain.
 */
const Body = z.object({
  event: z.string().min(1).max(64).optional(),
  ref: z.string().min(1).max(200).optional(),
});

const mapStats = (s: WakeSweepStats) => ({
  claimed: s.scanned,
  processed: s.woken,
  failed: s.failed,
  errors: s.errors.slice(0, 10),
});

async function sweep(event?: string | null, ref?: string | null): Promise<WakeSweepStats> {
  const origin = process.env.APP_ORIGIN;
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!origin || !secret) {
    return { scanned: 0, woken: 0, failed: 0, stalled: 0, results: [], errors: ["APP_ORIGIN/INGEST_WEBHOOK_SECRET not configured — parked loops cannot be woken from here"] };
  }
  return runWakeSweep(supabaseAdmin(), { origin, secret }, { event: event ?? null, ref: ref ?? null });
}

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });
  const stats = await withHeartbeat("loop-wake", () => sweep(parsed.data.event, parsed.data.ref), mapStats);
  return NextResponse.json({ ok: true, ...stats });
}

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization") ?? "", `Bearer ${cronSecret}`) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const stats = await withHeartbeat("loop-wake", () => sweep(null, null), mapStats);
  return NextResponse.json({ ok: true, ...stats });
}
