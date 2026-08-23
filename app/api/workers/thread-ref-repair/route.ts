import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { fireWorker } from "@/lib/ops/dispatch";
import {
  repairThreadRefs,
  threadRefRepairChainBody,
  type ThreadRefRepairStats,
} from "@/lib/email/thread-repair";

export const runtime = "nodejs";
export const maxDuration = 300;

/** X52.4: the caller's time budget, clamped to maxDuration−20 s — the last
 *  20 s belong to the marking writes and the chain dispatch (the
 *  signature-mine precedent). */
const MAX_DEADLINE_MS = maxDuration * 1000 - 20_000;

/**
 * /api/workers/thread-ref-repair — X52.4 (the X47.D.24 repair, fired): the
 * ONE idempotent pass over the null-thread_ref cohort (16,520 of 29,673
 * messages, 56% at the audit; every one predates the 2026-08-10 sync fix).
 * The live path needs nothing — ingest stamps thread_ref by construction;
 * this worker repairs the historical cohort from the R2 raws and stands down.
 *
 * One-off, secret-gated, NO cron (the email-repair / contact-dedup /
 * tonnage-identity precedent: fired by ops, self-chaining until
 * queue_empty). Deliberately in NONE of WORKERS/QUEUES/vercel.json —
 * ops-incidents binds that registry to crons exactly.
 *
 * Body: { tenant_id?, dry_run? (DEFAULT TRUE — an apply is an explicit
 * `dry_run: false`), limit? (rows per batch, default 200, max 500),
 * deadline_ms?, cursor? ({received_at, id} — the chain carries it),
 * chain_depth? }.
 *
 * Semantics (lib/email/thread-repair.ts owns them):
 *   - provider thread id re-normalized from the raw by the ingest's own
 *      normalizeUnipileEvent — repaired refs and new mail agree by
 *      construction;
 *   - fallback: RFC822 Message-ID/References/In-Reply-To → `mid:<root-id>`;
 *   - last resort: subject+participants signature, `recon:`-prefixed — a
 *     reconstructed thread is flagged by shape, never presented as real;
 *   - what cannot be derived stays null and is counted by cause
 *     (threadless / no_raw_ref / missing_raw) — genuinely thread-less mail
 *     is a normal outcome, never a fabricated ref;
 *   - idempotent: the cohort scan selects thread_ref-null rows, every write
 *     is guarded `.is("thread_ref", null)` — a re-run after apply writes
 *     zero rows;
 *   - deadline_hit / queue_empty are the honesty pair — never both true.
 */
const Body = z.object({
  tenant_id: z.string().uuid().optional(),
  dry_run: z.boolean().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  deadline_ms: z.number().int().min(1000).optional(),
  cursor: z.object({ received_at: z.string().min(1), id: z.string().min(1) }).optional(),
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
  const limit = parsed.data.limit ?? 200;
  const deadlineMs = Math.min(parsed.data.deadline_ms ?? MAX_DEADLINE_MS, MAX_DEADLINE_MS);
  const chainDepth = parsed.data.chain_depth ?? 0;
  const aim = { tenantId: parsed.data.tenant_id, limit, deadlineMs };

  try {
    const stats = await withHeartbeat("thread-ref-repair", async (): Promise<ThreadRefRepairStats> => {
      return repairThreadRefs(supabaseAdmin(), { ...aim, dryRun, cursor: parsed.data.cursor ?? null });
    }, (s) => ({
      claimed: s.scanned,
      processed: s.stamped_provider + s.stamped_headers + s.stamped_reconstructed,
      failed: s.errors.length ? 1 : 0,
      errors: s.errors.slice(0, 10),
      cursorBefore: s.cursor_before ? `${s.cursor_before.received_at}|${s.cursor_before.id}` : null,
      cursorAfter: s.cursor_after ? `${s.cursor_after.received_at}|${s.cursor_after.id}` : null,
    }));

    // the self-chain (the tonnage-identity precedent): apply runs chain while
    // the queue remains and the depth wall stands. A DRY RUN never chains —
    // one report.
    const next = dryRun ? null : threadRefRepairChainBody(stats, aim, chainDepth);
    let chained = false;
    if (next) {
      const fire = await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, secret, "/api/workers/thread-ref-repair", next);
      chained = fire.dispatched; // timeout-confirmed dispatch: the hop runs untethered
    }

    return NextResponse.json({
      status: "ok",
      ...stats,
      chained,
      note: stats.dry_run
        ? "DRY RUN — nothing written. Re-fire with dry_run:false to apply."
        : stats.queue_empty
          ? "cohort drained — the residue is named by cause (threadless / no_raw_ref / missing_raw): genuinely thread-less mail is a normal outcome, not a defect"
          : chained
            ? "work remains — chained until queue_empty or the depth wall"
            : "work remains but the chain stopped at the depth wall — re-fire with the returned cursor_after",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
