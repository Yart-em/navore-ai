import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { repairOutreachQueue, type QueueRepairStats } from "@/lib/outreach/queue-repair";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/outreach-queue-repair — X55.11: the ONE repair pass over the
 * stranded desk-queue rows. queue_message inserted status:"pending_approval",
 * a state NOTHING transitioned (the approve route accepts "proposed", the
 * send worker claims "approved") — every MCP-queued draft was a dead row.
 * The vocabulary is now ONE (proposed → approved → sending); this pass moves
 * the stranded cohort into it.
 *
 * One-off, secret-gated, NO cron (the email-repair / contact-dedup /
 * tonnage-identity precedent: fired by ops, re-invoked until stranded === 0).
 * Deliberately touches NONE of WORKERS/QUEUES/vercel.json — ops-incidents
 * binds that registry to crons.
 *
 * Body: { tenant_id?, dry_run? (DEFAULT TRUE — an apply is an explicit
 * `dry_run: false`), batch_size? }. Idempotent: a repaired row reads
 * "proposed", so the honest re-run finds zero.
 */

const Body = z.object({
  tenant_id: z.string().uuid().optional(),
  dry_run: z.boolean().optional(),
  batch_size: z.number().int().min(1).max(5000).optional(),
});

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });

  try {
    const result = await withHeartbeat("outreach-queue-repair", async (): Promise<QueueRepairStats> => {
      const db = supabaseAdmin();
      return repairOutreachQueue(db, {
        tenantId: parsed.data.tenant_id,
        dryRun: parsed.data.dry_run ?? true,
        batchSize: parsed.data.batch_size ?? 500,
      });
    }, (s) => ({
      claimed: s.stranded,
      processed: s.repaired,
      failed: s.errors.length ? 1 : 0,
      errors: s.errors.slice(0, 10),
    }));
    return NextResponse.json({
      status: "ok",
      ...result,
      note: result.dry_run
        ? "DRY RUN — nothing written. Re-fire with dry_run:false to apply."
        : result.stranded > result.repaired
          ? "work remains — re-invoke until stranded === 0"
          : "the stranded cohort is drained; the desk queue rides ONE status vocabulary from here",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
