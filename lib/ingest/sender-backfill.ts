/**
 * X30.4.2 — the sender-identity repair pass. Rows backfilled before the
 * normalizer carried the sender (and any row whose sender never landed) hold
 * their identity only in the R2 raw. This pass reads the raw, re-normalizes,
 * and stamps `messages.sender` — guarded `.is("sender", null)` so a live
 * value is never stomped. Idempotent by construction; countable by the
 * heartbeat.
 *
 * X30.4.5 — the WhatsApp shapes: chat items carry the sender as `sender_id`,
 * often an @lid value (WhatsApp's hidden identifier, NOT the phone). An @lid
 * is resolved to the phone via the chat-attendees API (`specifics.lid` →
 * `specifics.phone_number`), one fetch per chat, cached for the run. An
 * unresolvable lid is STILL STAMPED (the raw `…@lid` form): a null sender
 * re-scans forever and re-creates the head-of-line starvation this worker
 * exists to cure, and the stamped lid is honest, greppable, and upgradable —
 * `resolve_lid` mode re-scans `sender LIKE '%@lid'` rows and upgrades them to
 * phones once the attendee records are reachable (no R2 read: the lid and
 * thread_ref are already on the row).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getRawObject } from "@/lib/r2";
import { isLidIdentifier, normalizeUnipileEvent, resolveLidToPhone } from "@/lib/unipile";
import { unipileBase } from "@/lib/unipile-connect";
import { pool } from "@/lib/concurrency";

export interface SenderBackfillStats {
  tenant_id: string | null;
  mode: "null-sender" | "resolve-lid";
  scanned: number;
  stamped: number;
  no_sender_in_raw: number;
  missing_raw: number;
  /** @lid → phone via the attendees API. */
  lid_resolved: number;
  /** @lid stamped as-is (attendee record unreachable or phone-less). */
  lid_stamped: number;
  errors: string[];
}

export class AttendeesNotConfigured extends Error {
  constructor() {
    super("UNIPILE_API_KEY not configured — @lid senders cannot be resolved to phones (they are stamped as @lid and upgradable via resolve_lid)");
    this.name = "AttendeesNotConfigured";
  }
}

/** One chat's attendee list from Unipile. Fail-closed without the key. */
export async function fetchChatAttendees(chatId: string): Promise<unknown[]> {
  const apiKey = process.env.UNIPILE_API_KEY;
  if (!apiKey) throw new AttendeesNotConfigured();
  const res = await fetch(`${unipileBase()}/chats/${encodeURIComponent(chatId)}/attendees`, {
    signal: AbortSignal.timeout(20_000),
    headers: { "x-api-key": apiKey, accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Unipile attendees ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const payload = (await res.json()) as { items?: unknown[] } | unknown[];
  return Array.isArray(payload) ? payload : (payload.items ?? []);
}

/** Dependency seams for the test harness — production defaults are the real R2 + Unipile reads. */
export interface SenderBackfillDeps {
  getRaw?: (ref: string) => Promise<unknown>;
  fetchAttendees?: (chatId: string) => Promise<unknown[]>;
}

const LID_SCAN_PATTERN = "%@lid";

export async function runSenderBackfill(
  db: SupabaseClient,
  opts: { tenantId?: string; limit?: number; resolveLid?: boolean } & SenderBackfillDeps = {},
): Promise<SenderBackfillStats> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  const resolveLid = opts.resolveLid === true;
  const getRaw = opts.getRaw ?? getRawObject;
  const stats: SenderBackfillStats = {
    tenant_id: opts.tenantId ?? null,
    mode: resolveLid ? "resolve-lid" : "null-sender",
    scanned: 0, stamped: 0, no_sender_in_raw: 0, missing_raw: 0,
    lid_resolved: 0, lid_stamped: 0, errors: [],
  };

  // One attendees fetch per chat, memoized for the run — the WhatsApp cohort
  // is ~hundreds of messages per chat. The PROMISE is cached (synchronously,
  // before any await) so pooled rows on the same chat share one in-flight
  // fetch; a failure resolves null and is memoized too — one dead chat costs
  // one API call, not one per message.
  const attendeeCache = new Map<string, Promise<unknown[] | null>>();
  const attendeesFor = (chatId: string): Promise<unknown[] | null> => {
    let p = attendeeCache.get(chatId);
    if (!p) {
      p = (async () => {
        try {
          return await (opts.fetchAttendees ?? fetchChatAttendees)(chatId);
        } catch (e) {
          if (stats.errors.length < 20) stats.errors.push(`attendees ${chatId}: ${(e as Error).message.slice(0, 160)}`);
          return null;
        }
      })();
      attendeeCache.set(chatId, p);
    }
    return p;
  };

  let q = db
    .from("messages")
    .select("id, tenant_id, raw_ref, channel, thread_ref, sender")
    .order("received_at", { ascending: true })
    .limit(limit);
  // resolve-lid mode upgrades already-stamped lids (no raw read needed);
  // null-sender mode repairs rows whose identity lives only in the raw.
  q = resolveLid ? q.like("sender", LID_SCAN_PATTERN) : q.is("sender", null).not("raw_ref", "is", null);
  if (opts.tenantId) q = q.eq("tenant_id", opts.tenantId);
  const { data: rows, error } = await q;
  if (error) throw new Error(`sender-backfill scan: ${error.message}`);

  const outcome = await pool(rows ?? [], 16, async (row) => {
    stats.scanned++;
    try {
      let sender: string | null;
      if (resolveLid) {
        sender = (row.sender as string) ?? null;
      } else {
        const raw = await getRaw(row.raw_ref as string);
        sender = normalizeUnipileEvent(raw as Record<string, unknown>).sender;
      }
      if (sender && isLidIdentifier(sender)) {
        const chatId = (row.thread_ref as string) ?? null;
        const phone = chatId ? resolveLidToPhone(sender, await attendeesFor(chatId)) : null;
        if (!chatId && stats.errors.length < 20) stats.errors.push(`${row.id}: @lid sender with no thread_ref — cannot resolve`);
        if (phone) {
          sender = phone;
          stats.lid_resolved++;
        } else if (!resolveLid) {
          // Stamp the raw lid rather than leave null: a null sender re-scans
          // forever (the starvation this worker cures), and the stamped form
          // is exactly what resolve_lid mode selects later.
          stats.lid_stamped++;
        } else {
          return; // already a lid row, still unresolvable — nothing to write
        }
      }
      if (!sender) {
        if (!resolveLid) stats.no_sender_in_raw++;
        return;
      }
      let u = db.from("messages").update({ sender }).eq("id", row.id as string);
      u = resolveLid ? u.like("sender", LID_SCAN_PATTERN) : u.is("sender", null);
      const { error: uErr, data: marked } = await u.select("id");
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
