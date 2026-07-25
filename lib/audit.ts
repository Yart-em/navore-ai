import { createHash } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Hash-chained audit log append (SOW §4.2 — actually immutable, not schema-only).
 * Each row's hash = sha256(prev_hash || canonical payload). PostgREST bytea
 * format is "\\x<hex>" — plain Buffers serialize incorrectly (review fix #5).
 */
export async function appendAuditLog(
  db: SupabaseClient,
  actor: string,
  toolCall: Record<string, unknown>,
): Promise<void> {
  const { data: last } = await db
    .from("audit_log")
    .select("hash")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const prevHex =
    typeof last?.hash === "string" ? last.hash.replace(/^\\x/, "") : null;
  const payload = Buffer.from(
    JSON.stringify({ actor, toolCall, ts: new Date().toISOString() }),
  );
  const hash = createHash("sha256")
    .update(Buffer.concat([prevHex ? Buffer.from(prevHex, "hex") : Buffer.alloc(0), payload]))
    .digest("hex");

  await db.from("audit_log").insert({
    actor,
    tool_call: toolCall,
    prev_hash: prevHex ? `\\x${prevHex}` : null,
    hash: `\\x${hash}`,
  });
}
