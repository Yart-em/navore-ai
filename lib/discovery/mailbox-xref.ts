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

  // Batch the thread/contact resolution: 3 queries total (evidence, messages,
  // contacts), not 2 per sighting — 41 round trips for a 20-sighting answer.
  const rows = (ev ?? []).slice(0, limit);
  const msgIds = [...new Set(rows.map((r) => r.source_message_id as string | null).filter((x): x is string => x != null))];
  const msgById = new Map<string, { thread_ref: string | null; channel: string | null; contact_id: string | null }>();
  if (msgIds.length) {
    const { data: msgs, error: mErr } = await db.from("messages")
      .select("id, thread_ref, channel, contact_id")
      .in("id", msgIds);
    if (mErr) gaps.push(`messages read: ${mErr.message}`);
    for (const m of msgs ?? []) {
      msgById.set(m.id as string, { thread_ref: (m.thread_ref as string) ?? null, channel: (m.channel as string) ?? null, contact_id: (m.contact_id as string) ?? null });
    }
  }
  const contactIds = [...new Set([...msgById.values()].map((m) => m.contact_id).filter((x): x is string => x != null))];
  const contactById = new Map<string, { id: string; name: string | null }>();
  if (contactIds.length) {
    const { data: cts, error: cErr } = await db.from("contacts").select("id, name").in("id", contactIds);
    if (cErr) gaps.push(`contacts read: ${cErr.message}`);
    for (const c of cts ?? []) contactById.set(c.id as string, { id: c.id as string, name: (c.name as string) ?? null });
  }

  const sightings: MailboxSighting[] = [];
  for (const row of rows) {
    const payload = (row.payload ?? {}) as { subject?: string; indicated_rate?: { value?: number; unit?: string | null } };
    const msg = row.source_message_id ? msgById.get(row.source_message_id as string) ?? null : null;
    const contact = msg?.contact_id ? contactById.get(msg.contact_id) ?? null : null;
    sightings.push({
      evidence_id: row.id as string,
      seen_at: row.observed_at as string,
      fact_type: row.fact_type as string,
      vessel_name: payload.subject ?? null,
      contact,
      thread_ref: msg?.thread_ref ?? null,
      channel: msg?.channel ?? null,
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
