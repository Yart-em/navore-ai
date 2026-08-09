import type { SupabaseClient } from "@supabase/supabase-js";
import { getRawObject } from "@/lib/r2";
import { extractText } from "@/lib/pipeline/extract";

/**
 * One-off repair (Artem, 2026-08-09): heard orders materialized BEFORE the
 * source_text change carry no order text on the row — the extractor attaches
 * it at evidence-write time, so pre-change evidence can never supply it.
 * This walks desk_evidence heard rows missing terms.source_text and stamps
 * the capped message text from the R2 raw via source_message_id — the same
 * cap, the same reader functions the live path uses. Idempotent: a stamped
 * row never matches the scan again; a missing raw is counted, never fatal.
 * Same repair-lane precedent as email-repair (X42.29e).
 */

export interface OrderTextRepairStats {
  scanned: number;
  repaired: number;
  no_message: number;
  no_raw: number;
  errors: string[];
}

export const ORDER_TEXT_CAP = 8000; // the extractor's cap — one number, both paths

export async function repairOrderTexts(
  db: SupabaseClient,
  opts: {
    limit?: number;
    /** ISO floor on terms->>heard_at (Artem's ask: the file's rows, since the 7th). */
    since?: string | null;
    /** test seams — default to the live R2 reader + extractor text walk */
    readRaw?: (ref: string) => Promise<unknown>;
    toText?: (raw: unknown) => string;
  } = {},
): Promise<OrderTextRepairStats> {
  const stats: OrderTextRepairStats = { scanned: 0, repaired: 0, no_message: 0, no_raw: 0, errors: [] };
  const readRaw = opts.readRaw ?? getRawObject;
  const toText = opts.toText ?? extractText;

  let q = db
    .from("cargo_orders")
    .select("id, terms")
    .eq("status", "heard")
    .eq("terms->>source", "desk_evidence")
    .is("terms->>source_text", null)
    .limit(Math.max(1, opts.limit ?? 200));
  if (opts.since) q = q.gte("terms->>heard_at", opts.since);
  const { data: rows, error } = await q;
  if (error) throw new Error(`order-text scan: ${error.message}`);

  for (const row of rows ?? []) {
    stats.scanned++;
    const terms = (row.terms ?? {}) as Record<string, unknown>;
    const msgId = typeof terms.source_message_id === "string" ? terms.source_message_id : null;
    if (!msgId) { stats.no_message++; continue; }
    try {
      const { data: msg } = await db.from("messages").select("raw_ref").eq("id", msgId).maybeSingle();
      const rawRef = (msg?.raw_ref as string | null) ?? null;
      if (!rawRef) { stats.no_raw++; continue; }
      const text = toText(await readRaw(rawRef)).slice(0, ORDER_TEXT_CAP);
      if (!text.trim()) { stats.no_raw++; continue; }
      const { error: upErr } = await db
        .from("cargo_orders")
        .update({ terms: { ...terms, source_text: text, source_text_repaired_at: new Date().toISOString() } })
        .eq("id", row.id as string)
        .is("terms->>source_text", null); // a concurrent stamp (or the live path) wins
      if (upErr) stats.errors.push(`${row.id}: update — ${upErr.message}`);
      else stats.repaired++;
    } catch (e) {
      stats.errors.push(`${row.id}: ${(e as Error).message.slice(0, 160)}`);
    }
  }
  return stats;
}
