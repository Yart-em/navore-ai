/**
 * X30.4.2 — the sender-identity repair pass. Rows backfilled before the
 * normalizer carried the sender (and any row whose sender never landed) hold
 * their identity only in the R2 raw. This pass reads the raw, re-normalizes,
 * and stamps `messages.sender` — guarded `.is("sender", null)` so a live
 * value is never stomped. Idempotent by construction; countable by the
 * heartbeat.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getRawObject } from "@/lib/r2";
import { normalizeUnipileEvent } from "@/lib/unipile";
import { pool } from "@/lib/concurrency";

export interface SenderBackfillStats {
  tenant_id: string | null;
  scanned: number;
  stamped: number;
  no_sender_in_raw: number;
  missing_raw: number;
  errors: string[];
}

export async function runSenderBackfill(
  db: SupabaseClient,
  opts: { tenantId?: string; limit?: number } = {},
): Promise<SenderBackfillStats> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  const stats: SenderBackfillStats = {
    tenant_id: opts.tenantId ?? null,
    scanned: 0, stamped: 0, no_sender_in_raw: 0, missing_raw: 0, errors: [],
  };

  let q = db
    .from("messages")
    .select("id, tenant_id, raw_ref, channel")
    .is("sender", null)
    .not("raw_ref", "is", null)
    .order("received_at", { ascending: true })
    .limit(limit);
  if (opts.tenantId) q = q.eq("tenant_id", opts.tenantId);
  const { data: rows, error } = await q;
  if (error) throw new Error(`sender-backfill scan: ${error.message}`);

  const outcome = await pool(rows ?? [], 16, async (row) => {
    stats.scanned++;
    try {
      const raw = await getRawObject(row.raw_ref as string);
      const normalized = normalizeUnipileEvent(raw as Record<string, unknown>);
      if (!normalized.sender) {
        stats.no_sender_in_raw++;
        return;
      }
      const { error: uErr, data: marked } = await db
        .from("messages")
        .update({ sender: normalized.sender })
        .eq("id", row.id as string)
        .is("sender", null)
        .select("id");
      if (uErr) { stats.errors.push(`${row.id}: ${uErr.message}`); return; }
      if ((marked ?? []).length > 0) stats.stamped++;
    } catch (e) {
      if ((e as Error).message.includes("404") || (e as Error).message.includes("not found")) stats.missing_raw++;
      else stats.errors.push(`${row.id}: ${(e as Error).message}`);
    }
  });
  for (const r of outcome.results) {
    if (r.status === "rejected") stats.errors.push(`pool: ${String(r.reason).slice(0, 120)}`);
  }
  return stats;
}
