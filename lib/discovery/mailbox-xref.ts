import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * X16.0 — mailbox cross-reference, FIRST in the contact waterfall. Before
 * any external operator resolution: has THIS DESK's ledger seen the vessel?
 * A vessel the inbox has seen arrives with a channel attached — the broker
 * who circulated her is a known, often-confirmed contact, and fixing via
 * that broker both bypasses the operator-resolution gap and respects market
 * etiquette (the vessel "belongs" to the introducing broker).
 *
 * Mailbox-known vessels outrank cold ones at equal fit — a contact path is
 * worth more than a marginally shorter ballast.
 */

export interface MailboxSighting {
  evidence_id: string;
  seen_at: string;
  fact_type: string;
  vessel_name: string | null;
  /** the party who showed her to us, when the thread resolves to a contact */
  contact: { id: string; name: string | null } | null;
  thread_ref: string | null;
  channel: string | null;
  indicated_rate: { value: number; unit: string | null } | null;
}

export interface MailboxXrefResult {
  mailbox_known: boolean;
  sightings: MailboxSighting[];
  /** the strongest contact path (most recent with a named contact), when one exists */
  best_contact: { id: string; name: string | null; seen_at: string } | null;
  gaps: string[];
}

export async function mailboxXref(
  db: SupabaseClient,
  query: { imo?: number | null; vesselName?: string | null; limit?: number },
): Promise<MailboxXrefResult> {
  const limit = Math.min(Math.max(query.limit ?? 5, 1), 20);
  const gaps: string[] = [];
  if (!query.imo && !query.vesselName) {
    return { mailbox_known: false, sightings: [], best_contact: null, gaps: ["mailbox_xref needs an imo or a vessel name"] };
  }

  let q = db.from("evidence")
    .select("id, fact_type, payload, observed_at, source_message_id")
    .order("observed_at", { ascending: false })
    .limit(50);
  if (query.imo) q = q.eq("imo", query.imo);
  else q = q.ilike("payload->>subject", `%${query.vesselName}%`);
  const { data: ev, error } = await q;
  if (error) throw new Error(`mailbox_xref evidence read: ${error.message}`);

  const sightings: MailboxSighting[] = [];
  for (const row of (ev ?? []).slice(0, limit)) {
    const payload = (row.payload ?? {}) as { subject?: string; indicated_rate?: { value?: number; unit?: string | null } };
    let contact: MailboxSighting["contact"] = null;
    let threadRef: string | null = null;
    let channel: string | null = null;
    if (row.source_message_id) {
      const { data: msg, error: mErr } = await db.from("messages")
        .select("thread_ref, channel, contact_id")
        .eq("id", row.source_message_id as string)
        .maybeSingle();
      if (mErr) gaps.push(`message ${row.source_message_id}: ${mErr.message}`);
      if (msg) {
        threadRef = (msg.thread_ref as string) ?? null;
        channel = (msg.channel as string) ?? null;
        if (msg.contact_id) {
          const { data: ct } = await db.from("contacts").select("id, name").eq("id", msg.contact_id as string).maybeSingle();
          if (ct) contact = { id: ct.id as string, name: (ct.name as string) ?? null };
        }
      }
    }
    sightings.push({
      evidence_id: row.id as string,
      seen_at: row.observed_at as string,
      fact_type: row.fact_type as string,
      vessel_name: payload.subject ?? null,
      contact,
      thread_ref: threadRef,
      channel,
      indicated_rate: payload.indicated_rate?.value != null
        ? { value: payload.indicated_rate.value as number, unit: payload.indicated_rate.unit ?? null }
        : null,
    });
  }

  const withContact = sightings.filter((s) => s.contact != null);
  const best = withContact.length ? { id: withContact[0].contact!.id, name: withContact[0].contact!.name, seen_at: withContact[0].seen_at } : null;
  if (sightings.length === 0) gaps.push("the desk's ledger has never seen this vessel — cold; the external waterfall (X16.2) is the lane");
  else if (!best) gaps.push("seen in the ledger but no thread contact resolved — the message's counterparty was never identified");

  return { mailbox_known: sightings.length > 0, sightings, best_contact: best, gaps };
}
