import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { fireWorker } from "@/lib/ops/dispatch";
import {
  runReachBackfill,
  reachBackfillChainBody,
  type ReachBackfillStats,
} from "@/lib/ais/reach-backfill";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/reach-backfill — X55.5's ONE commissioned geometry backfill.
 *
 * Basins are the control flow (X49.2 wins; the X42.34 radius keystone lost).
 * The lane ensures geometry on entry now, but the standing fleet of
 * pre-X55.5 orders gets one commissioned pass here: every active/heard order
 * lacking a complete, inputs-current reach_basins set runs the same ensure
 * — the vendor-cached chokepoint graph first, the legacy radial circle the
 * NAMED fallback when the vendor is dark. Named counts: computed,
 * fallback_radial, no_load_port (refused loudly, listed per order),
 * no_cancelling (listed — the lane still enters those; gates_inert, X49.3).
 *
 * One-off, secret-gated, NO cron (the email-repair / contact-dedup /
 * tonnage-identity precedent: fired by ops, self-chaining until
 * queue_empty). Deliberately touches NONE of WORKERS/QUEUES/vercel.json —
 * ops-incidents binds that registry to crons EXACTLY, and a POST-only
 * secret-gated route is not cron-shaped (ops-pipeline walks for those).
 *
 * Body: { tenant_id?, dry_run? (DEFAULT TRUE — an apply is an explicit
 * `dry_run: false`), batch_size? (orders ensured per hop, default 20, max
 * 100 — a cold POL costs up to 12 graph legs, so the hop stays inside the
 * 300 s ceiling), chain_depth? }.
 *
 * Semantics (lib/ais/reach-backfill.ts owns them):
 *   - dry_run runs the FULL compute (the vendor legs it rides stay in the
 *     permanent sea_route_cache either way — an apply then reads them free)
 *     and writes NOTHING to cargo_orders;
 *   - idempotent: the ensure functions' freshness/inputs key skips a
 *     complete current set — the honest re-run computes ZERO;
 *   - queue_empty / the stall rule are the honesty pair: a run that moves
 *     nothing fires nothing (a vendor-dark pass names itself and stops).
 */

const Body = z.object({
  tenant_id: z.string().uuid().optional(),
  dry_run: z.boolean().optional(),
  batch_size: z.number().int().min(1).max(100).optional(),
  chain_depth: z.number().int().min(0).optional(),
});

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });

  const dryRun = parsed.data.dry_run ?? true;
  const batchSize = parsed.data.batch_size ?? 20;
  const chainDepth = parsed.data.chain_depth ?? 0;

  try {
    const stats = await withHeartbeat("reach-backfill", async (): Promise<ReachBackfillStats> => {
      return runReachBackfill(
        { dryRun, batchSize, tenantId: parsed.data.tenant_id },
        supabaseAdmin(),
      );
    }, (s) => ({
      claimed: s.scanned,
      processed: s.computed + s.fallback_radial,
      failed: s.errors.length ? s.errors.length : 0,
      errors: s.errors.slice(0, 10).map((e) => `${e.order_id}: ${e.reason}`),
    }));

    // the self-chain (the tonnage-identity precedent): work remains AND this
    // run moved work AND the depth wall stands. A DRY RUN never chains.
    const next = dryRun ? null : reachBackfillChainBody(stats, { tenantId: parsed.data.tenant_id, batchSize }, chainDepth);
    let chained = false;
    if (next) {
      const fire = await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, secret, "/api/workers/reach-backfill", next);
      chained = fire.dispatched; // timeout-confirmed dispatch: the hop runs untethered
    }

    return NextResponse.json({
      status: "ok",
      ...stats,
      chained,
      note: stats.dry_run
        ? `DRY RUN — nothing written to cargo_orders (the compute DID fire: ${stats.computed} order(s) would gain the basin set, ${stats.fallback_radial} would ride the named radial fallback; the sea_route_cache legs it rode stay cached). Re-fire with dry_run:false to apply.`
        : stats.queue_empty
          ? `cohort drained — ${stats.computed} computed, ${stats.fallback_radial} radial-fallback, ${stats.no_load_port.length} refused (no load port, listed), ${stats.no_cancelling.length} without any cancellable window (listed); the lane's entry ensure keeps every later order covered (X55.5)`
          : chained
            ? "work remains — chained until queue_empty or a stall (a run that moves nothing fires nothing)"
            : "work remains but the chain stopped (nothing moved — the vendor is likely dark — or the depth wall) — re-fire when it answers",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
