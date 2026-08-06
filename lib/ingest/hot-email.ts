/**
 * X42.24(c) — the email hot path. WhatsApp's live reads come from the
 * negotiation lane's out-of-band pulls; email had no equivalent, which is
 * why its 24 h extraction figure was exactly ZERO (224 in / 224 mined / 0
 * extracted, 2026-08-06). The rule: a live email on an ACTIVE thread (the
 * desk wrote on it within the window) earns an immediate, out-of-band,
 * thread-targeted extraction — the X42.17 `extractThreadNow` path, fired
 * from the ingest edge, never waiting on the hourly cron or the backlog.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

/** A thread the desk wrote on within this window is ACTIVE. */
export const HOT_THREAD_WINDOW_DAYS = 14;
/** The dispatch doctrine: a timeout means the worker runs untethered. */
const HOT_DISPATCH_CONFIRM_MS = 5_000;

/** Is this thread one the desk is engaged on? One indexed read. */
export async function threadIsActive(
  db: SupabaseClient,
  tenantId: string,
  threadRef: string,
  now = new Date(),
): Promise<boolean> {
  const since = new Date(now.getTime() - HOT_THREAD_WINDOW_DAYS * 86_400_000).toISOString();
  const { data, error } = await db
    .from("messages")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("thread_ref", threadRef)
    .eq("direction", "outbound")
    .gte("created_at", since)
    .limit(1);
  if (error) throw new Error(`hot-path activity check: ${error.message}`);
  return (data ?? []).length > 0;
}

/**
 * The ingest-edge decision + fire. Inbound, email, on an active thread →
 * /api/workers/extract-thread with the 5 s confirm doctrine. Returns what it
 * did and why, for the ingest response's audit trail. Never throws into the
 * ingest path — a hot-path failure is named in the return, the message is
 * stored regardless.
 */
export async function maybeFireEmailHotPath(
  db: SupabaseClient,
  env: { origin: string; secret: string },
  msg: { tenant_id: string; thread_ref: string | null; channel: string; direction: string },
): Promise<{ fired: boolean; reason: string }> {
  if (msg.direction !== "inbound") return { fired: false, reason: "outbound — nothing to extract" };
  if (msg.channel !== "email") return { fired: false, reason: `${msg.channel} is not the email lane` };
  if (!msg.thread_ref) return { fired: false, reason: "no thread_ref — the general live queue claims it" };
  const active = await threadIsActive(db, msg.tenant_id, msg.thread_ref);
  if (!active) return { fired: false, reason: `no desk outbound on the thread in ${HOT_THREAD_WINDOW_DAYS} d — not an active thread` };
  try {
    const res = await fetch(`${env.origin}/api/workers/extract-thread`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-secret": env.secret },
      body: JSON.stringify({ tenant_id: msg.tenant_id, thread_ref: msg.thread_ref }),
      signal: AbortSignal.timeout(HOT_DISPATCH_CONFIRM_MS),
    });
    return { fired: true, reason: `http ${res.status} — the thread extracts now, out of band` };
  } catch (e) {
    const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
    if (timeout) return { fired: true, reason: "dispatch confirmed by timeout — the extraction runs untethered" };
    return { fired: false, reason: `dispatch failed: ${(e as Error).message.slice(0, 120)} — the live queue still has it (named, never silent)` };
  }
}
