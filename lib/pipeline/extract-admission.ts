/**
 * X42.26 — the extraction admission gate, INVERTED (Artem, 2026-08-07:
 * "only ignore the contacts which are in ignore list and process everything
 * else. even the new email comes from fresh address which is not in
 * contacts — we should process"). Supersedes X28.5's allowlist default — a
 * doctrine change, not a patch:
 *
 *   (a) ADMIT BY DEFAULT. A first message from an address we have never seen
 *       is the single most valuable class of inbound a brokerage receives.
 *       The allowlist meant new business was structurally invisible until a
 *       human added the contact by hand — backwards.
 *   (b) REFUSE only on an explicit ignore-list hit (contact_suppression:
 *       suppressed_sender / nonmaritime_sender by the reason text).
 *   (c) `blessed`/`contacts` is no longer an admission input AT ALL — the
 *       allowlist was silently INCOMPLETE (a 1,000-row PostgREST cap against
 *       5,053 contacts blessed only the first 1,000 — all 15,208 held
 *       messages came from contacts ranked >1,000). A denylist has no
 *       completeness requirement: a missing row means we process something
 *       we might have skipped, never that we go deaf.
 *   (d) The "held_unmined" state and its hourly re-hold loop are DELETED —
 *       not tuned. The learn-once judgement for a never-before-seen sender
 *       (the cheap X28 kill stages) lives in the chunk processor, where the
 *       raw text exists.
 *
 * Own-origin and no-sender admission are unchanged.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type Admission =
  | { admit: true; reason: "own_origin" | "no_sender" | "default" }
  | { admit: false; action: "mark"; reason: "suppressed_sender" | "nonmaritime_sender" };

export interface SenderGate {
  /** channel key → the suppression reason text. BOTH forms ride (the raw
   *  string AND the digit key) — a "+90 532 …" vs "90532…" format difference
   *  never reopens the gate. */
  suppressed: Map<string, string>;
  /** Kept for report compatibility — the inverted gate never truncates
   *  (suppression is paginated); an entry here means the count(*) disagreed. */
  truncated: string[];
}

/** Both lookup forms for a sender. */
export function channelKeys(sender: string): string[] {
  const raw = sender.trim().toLowerCase();
  const digits = raw.replace(/[^\d]/g, "");
  return digits.length >= 7 && digits !== raw ? [raw, digits] : [raw];
}

/**
 * The inverted rule: ADMIT unless the ignore list says no. The desk's own
 * traffic and sender-less rows admit exactly as before.
 */
export function admitSender(
  msg: { sender: string | null; is_own_origin: boolean },
  gate: SenderGate,
): Admission {
  // The desk's own traffic is always admitted — own-origin senders are never
  // mined, and the echo-chamber guard (is_own_origin) already rides the evidence.
  if (msg.is_own_origin) return { admit: true, reason: "own_origin" };
  // No sender is nothing to gate on — admitted, but COUNTED apart.
  if (!msg.sender) return { admit: true, reason: "no_sender" };
  const keys = channelKeys(msg.sender);
  for (const k of keys) {
    const sup = gate.suppressed.get(k);
    if (sup !== undefined) {
      return {
        admit: false,
        action: "mark",
        reason: /not maritime/i.test(sup) ? "nonmaritime_sender" : "suppressed_sender",
      };
    }
  }
  // X42.26: a sender nobody has judged is ADMITTED — the first message from
  // a new address is the most valuable class there is.
  return { admit: true, reason: "default" };
}

const GATE_PAGE = 1000; // the PostgREST cap — the page size, never the total

/**
 * Load one tenant's ignore list — PAGINATED until a short page (X42.26 rule
 * 3: the ignore list is now the only correctness-critical set; truncation is
 * measured against count(*), never against a hardcoded constant).
 */
export async function loadSenderGate(db: SupabaseClient, tenantId: string): Promise<SenderGate> {
  const suppressed = new Map<string, string>();
  const truncated: string[] = [];

  let expected: number | null = null;
  let rowsRead = 0;
  for (let from = 0; ; from += GATE_PAGE) {
    const { data: supRows, error: supErr, count } = await db
      .from("contact_suppression")
      .select("channel_id, reason", { count: "exact" })
      .eq("tenant_id", tenantId)
      .is("cleared_at", null)
      .order("id", { ascending: true })
      .range(from, from + GATE_PAGE - 1);
    if (supErr) throw new Error(`gate suppression read: ${supErr.message}`);
    if (count != null) expected = count;
    rowsRead += (supRows ?? []).length;
    for (const s of supRows ?? []) {
      const raw = String(s.channel_id).trim().toLowerCase();
      const reason = String(s.reason ?? "");
      suppressed.set(raw, reason);
      const digits = raw.replace(/[^\d]/g, "");
      if (digits.length >= 7) suppressed.set(digits, reason);
    }
    if ((supRows ?? []).length < GATE_PAGE) break;
  }
  // truncation is measured against count(*), never a hardcoded constant —
  // the 1,000-row cap against 5,053 contacts is exactly what this catches
  if (expected != null && rowsRead < expected) truncated.push("contact_suppression");
  return { suppressed, truncated };
}
