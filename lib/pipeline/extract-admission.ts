/**
 * X28.5 — the extraction admission gate. Checked at claim time, BEFORE any
 * model call, so LLM extraction spend is proportional to genuine
 * counterparty traffic only:
 *
 *   (a) sender in contact_suppression (the permanent ignore list)
 *       → never extracted — marked processed, reason suppressed_sender,
 *         zero LLM, forever.
 *   (b) sender judged NOT MARITIME by the X27/X28 mining cascade
 *       → same treatment, reason nonmaritime_sender. (Both live in
 *         contact_suppression; the cascade's stage-3 judgment rows name
 *         "not maritime" in their reason — that text is the split.)
 *   (c) sender not yet mined → HELD for the mining lane first (the X27.6
 *       ordering: mining fires before any per-message LLM). The row stays
 *       unprocessed and is re-evaluated on the next run, after mining has
 *       judged the sender.
 *   (d) sender cleared by mining (on the book) → extracted.
 *
 * Two admissions bypass the gate by construction: the desk's OWN traffic
 * (is_own_origin — own-origin senders are never mined, and holding them
 * would starve the desk's own recaps, the X27.2 corpus) and messages with
 * NO sender (nothing to gate on — counted separately, never silently).
 *
 * Truncation fails toward HOLD, never toward admit: a gate row past the
 * scan limit reads as unmined (no LLM spend), never as blessed.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type Admission =
  | { admit: true; reason: "own_origin" | "no_sender" | "blessed" }
  | { admit: false; action: "mark"; reason: "suppressed_sender" | "nonmaritime_sender" }
  | { admit: false; action: "hold"; reason: "unmined_sender" };

export interface SenderGate {
  /** channel key → the suppression reason text. BOTH forms ride (the raw
   *  string AND the digit key) — the same dual-write mining uses, so a
   *  "+90 532 …" vs "90532…" format difference never reopens the gate. */
  suppressed: Map<string, string>;
  /** contact channel keys (digit form for chat, lowercase for email). */
  blessed: Set<string>;
  /** The load hit the scan cap — senders beyond it read unmined (HELD, the
   *  safe direction) but the caller must say so loudly, not silently. */
  truncated: string[];
}

/** Both lookup forms for a sender. */
export function channelKeys(sender: string): string[] {
  const raw = sender.trim().toLowerCase();
  const digits = raw.replace(/[^\d]/g, "");
  return digits.length >= 7 && digits !== raw ? [raw, digits] : [raw];
}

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
  if (keys.some((k) => gate.blessed.has(k))) return { admit: true, reason: "blessed" };
  return { admit: false, action: "hold", reason: "unmined_sender" };
}

const GATE_SCAN_LIMIT = 10000; // copilot measured 5,043 contacts (2026-08-05) — the old 5000 truncated 43 ARBITRARILY (no order); ordered now, and truncation is a named flag, never silent

/**
 * Load one tenant's gate — the SAME key construction the mining cascade
 * uses for the book and the suppression list (lib/mining/mine.ts), so a
 * sender the cascade blessed reads blessed here, byte for byte.
 */
export async function loadSenderGate(db: SupabaseClient, tenantId: string): Promise<SenderGate> {
  const suppressed = new Map<string, string>();
  const blessed = new Set<string>();
  const truncated: string[] = [];

  const { data: supRows, error: supErr } = await db
    .from("contact_suppression")
    .select("channel_id, reason")
    .eq("tenant_id", tenantId)
    .is("cleared_at", null)
    .order("id", { ascending: true })
    .limit(GATE_SCAN_LIMIT);
  if (supErr) throw new Error(`gate suppression read: ${supErr.message}`);
  if ((supRows ?? []).length >= GATE_SCAN_LIMIT) truncated.push("contact_suppression");
  for (const s of supRows ?? []) {
    const raw = String(s.channel_id).trim().toLowerCase();
    const reason = String(s.reason ?? "");
    suppressed.set(raw, reason);
    const digits = raw.replace(/[^\d]/g, "");
    if (digits.length >= 7) suppressed.set(digits, reason);
  }

  const { data: contacts, error: cErr } = await db
    .from("contacts")
    .select("id, channel_ids")
    .eq("tenant_id", tenantId)
    .order("id", { ascending: true })
    .limit(GATE_SCAN_LIMIT);
  if (cErr) throw new Error(`gate contacts read: ${cErr.message}`);
  if ((contacts ?? []).length >= GATE_SCAN_LIMIT) truncated.push("contacts");
  for (const c of contacts ?? []) {
    const ids = (c.channel_ids ?? {}) as {
      wa?: (string | { v: string })[];
      email?: (string | { v: string })[];
      tg?: (string | { v: string })[];
    };
    for (const e of ids.wa ?? []) {
      const v = String(typeof e === "string" ? e : e.v).replace(/[^\d]/g, "");
      if (v) blessed.add(v);
    }
    for (const e of [...(ids.email ?? []), ...(ids.tg ?? [])]) {
      const v = String(typeof e === "string" ? e : e.v).trim().toLowerCase();
      if (v) blessed.add(v);
    }
  }
  return { suppressed, blessed, truncated };
}
