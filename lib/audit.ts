import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Hash-chained audit log append (SOW §4.2 — actually immutable, not schema-only).
 *
 * The chain is computed by the `audit_log_chain` BEFORE INSERT trigger
 * (migration 0007), not here. It used to be computed client-side in two round
 * trips — read the head hash, then insert chaining off it — which forked the
 * chain whenever two workers appended concurrently: both read the same head,
 * both wrote rows claiming it as their predecessor, and the "each row commits
 * to all prior history" property the chain exists to provide was gone.
 *
 * In the trigger, read-head-and-append is one statement under an advisory lock,
 * so appenders serialise. It also means prev_hash/hash cannot be spoofed by a
 * caller: the trigger overwrites whatever is supplied.
 *
 * `select * from audit_log_verify()` re-derives the chain; an empty result
 * means intact.
 */
export async function appendAuditLog(
  db: SupabaseClient,
  actor: string,
  toolCall: Record<string, unknown>,
): Promise<void> {
  const { error } = await db.from("audit_log").insert({ actor, tool_call: toolCall });
  // A silent audit failure is worse than a noisy worker: the run it was meant
  // to record happened either way, and only the record of it is missing.
  if (error) throw new Error(`audit append failed for ${actor}: ${error.message}`);
}
