import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * X55.11 — the repair pass over the stranded desk-queue rows.
 *
 * Before the vocabulary fix, MCP `queue_message` inserted
 * `status: "pending_approval"` — a state NOTHING transitioned (the approve
 * route accepts "proposed", the send worker claims "approved"), so every
 * MCP-queued draft was a dead row. The vocabulary is now ONE
 * (proposed → approved → sending); this pass moves the stranded cohort into
 * it and reports counts.
 *
 * Semantics (the contact-dedup / tonnage-identity one-off precedent):
 *   - dry_run DEFAULT TRUE — an apply is an explicit `dry_run: false`;
 *   - idempotent: a repaired row reads "proposed", so the honest re-run finds
 *     zero stranded;
 *   - the flip is conditional (`.eq("status", STRANDED)`) — a concurrent
 *     approve/cancel wins and the row is skipped, never dragged back;
 *   - the move is stamped on the row (`meta.x55_11_repaired`), so "how did
 *     this draft enter the queue" stays explicable in one line.
 *
 * The guardrails are NOT re-run here by design: they are the queue-time gate
 * going forward, and every repaired row still stops at the human approval
 * gate (F5) — the repair restores the DEAD rows to a working lane, it does
 * not approve anything.
 */

export interface QueueRepairStats {
  dry_run: boolean;
  /** Rows found in the no-transition state. */
  stranded: number;
  /** Rows moved to the working vocabulary (would-move, in a dry run). */
  repaired: number;
  errors: string[];
}

/** The pre-X55.11 queue_message insert — a state with no transition out. */
export const STRANDED_STATUS = "pending_approval";
/** The working vocabulary's entry state — what /api/outreach/approve accepts. */
export const WORKING_STATUS = "proposed";

export async function repairOutreachQueue(
  db: SupabaseClient,
  opts: { tenantId?: string; dryRun?: boolean; batchSize?: number } = {},
): Promise<QueueRepairStats> {
  const dryRun = opts.dryRun ?? true;
  const stats: QueueRepairStats = { dry_run: dryRun, stranded: 0, repaired: 0, errors: [] };

  let q = db
    .from("outreach_log")
    .select("id, tenant_id, status, meta, created_at")
    .eq("status", STRANDED_STATUS)
    .order("created_at", { ascending: true })
    .limit(opts.batchSize ?? 500);
  if (opts.tenantId) q = q.eq("tenant_id", opts.tenantId);
  const { data, error } = await q;
  if (error) throw new Error(`stranded-row scan: ${error.message}`);

  const rows = data ?? [];
  stats.stranded = rows.length;
  for (const row of rows) {
    if (dryRun) {
      stats.repaired++;
      continue;
    }
    const meta = (row.meta as Record<string, unknown> | null) ?? {};
    const { data: flipped, error: uErr } = await db
      .from("outreach_log")
      .update({
        status: WORKING_STATUS,
        meta: { ...meta, x55_11_repaired: { from: STRANDED_STATUS, at: new Date().toISOString() } },
      })
      .eq("id", row.id as string)
      .eq("status", STRANDED_STATUS) // a concurrent approve/cancel wins; 0 rows = skip
      .select("id");
    if (uErr) {
      stats.errors.push(`${row.id}: ${uErr.message}`);
      continue;
    }
    if (!flipped?.length) continue;
    stats.repaired++;
  }
  return stats;
}
