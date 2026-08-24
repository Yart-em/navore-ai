import type { SupabaseClient } from "@supabase/supabase-js";
import { putRawObject } from "@/lib/r2";

/**
 * X25.3 — the outbound record. Any message A-Navore generates is persisted in
 * full, whether it is sent, rejected, or left to expire: body to R2 exactly
 * like inbound (`raw_ref`), one row in `messages` (direction outbound,
 * is_own_origin — the own plane), linked to the outreach row it was generated
 * for.
 *
 * The approved draft and the sent body are stored SEPARATELY when they
 * differ: a human edit before sending is the single most valuable training
 * signal the system produces, and it used to be discarded.
 *
 * Safe by construction: extract.ts and detect-fixtures both claim
 * `direction = 'inbound'`, so our own words are never extracted back into the
 * market plane; detect-fixtures reads siblings of both directions as thread
 * context, so the record makes negotiation-thread reading better.
 */

export interface OutboundRecordInput {
  tenantId: string;
  outreachId: string;
  contactId: string | null;
  /** The channel the message went (or would have gone) out on. */
  channel: string;
  /** What A-Navore proposed and the human approved. */
  proposed: { subject?: string; text: string };
  /** What actually went out. Null for a rejected/expired proposal. */
  sent: { subject?: string; text: string } | null;
  providerIds: Record<string, string> | null;
  /** Composer provenance (model, prompt version, capability, turn id) — only
   *  ever what the composer supplied, never invented. */
  generatedBy: Record<string, unknown> | null;
  editedByHuman: boolean;
  terminal: "sent" | "rejected" | "expired";
  at: string;
}

export interface OutboundRecord {
  messageId: string;
  rawRef: string;
  /** True when the row already existed — a retry after a crash between the
   *  record and the outreach update must not double-write. */
  already: boolean;
}

export async function recordOutboundMessage(
  db: SupabaseClient,
  input: OutboundRecordInput,
): Promise<OutboundRecord> {
  // Idempotent per (outreach, terminal, channel): the send worker's
  // never-double-send guard reads meta.provider_message_id, which is written
  // AFTER this — a crash in between would otherwise record twice. Channel is
  // part of the key since X55.3: with outbound WA live, one outreach row can
  // produce TWO real sends — the email and its X42.12(b) WA shadow — and each
  // is a different message that must record; the shadow is not a retry of the
  // email.
  const { data: existing, error: readErr } = await db
    .from("messages")
    .select("id, raw_ref")
    .eq("outreach_id", input.outreachId)
    .eq("direction", "outbound")
    .eq("channel", input.channel)
    .limit(1)
    .maybeSingle();
  if (readErr) throw new Error(`outbound record read: ${readErr.message}`);
  if (existing) return { messageId: existing.id as string, rawRef: existing.raw_ref as string, already: true };

  const rawRef = await putRawObject(input.tenantId, {
    channel: input.channel,
    providerEventId: `outreach/${input.outreachId}/${input.terminal}`,
    receivedAt: input.at,
    raw: {
      kind: "outbound_record",
      terminal: input.terminal,
      // both bodies verbatim, named — approved ≠ sent is visible, never merged
      proposed: input.proposed,
      sent: input.sent,
      edited_by_human: input.editedByHuman,
      provider_ids: input.providerIds,
    },
  });

  const { data: row, error } = await db
    .from("messages")
    .insert({
      tenant_id: input.tenantId,
      channel: input.channel,
      thread_ref: null,
      contact_id: input.contactId,
      raw_ref: rawRef,
      received_at: input.at,
      direction: "outbound",
      is_own_origin: true,
      outreach_id: input.outreachId,
      provider_ids: input.providerIds,
      generated_by: input.generatedBy,
      edited_by_human: input.editedByHuman,
    })
    .select("id")
    .single();
  if (error) throw new Error(`outbound messages insert: ${error.message}`);
  return { messageId: row.id as string, rawRef, already: false };
}

/** The provenance bundle an outreach draft may carry — passed through, or null. */
export function draftGeneratedBy(draft: unknown): Record<string, unknown> | null {
  const g = (draft as { generated_by?: unknown } | null)?.generated_by;
  return g && typeof g === "object" && !Array.isArray(g) ? (g as Record<string, unknown>) : null;
}

/**
 * The approval-edit decision (bounty M2). Checking only `.text` dropped a
 * subject-only edit on the floor, and a text-only edit then REPLACED the
 * whole draft — the human's body went out under the generic template
 * subject, which is precisely the "template substitution after the fact" the
 * stored-draft rule forbids. An edit is per-field, and the final draft MERGES
 * over the proposed one, so an untouched field keeps its crafted value.
 */
export function decideApprovalEdit(
  draft: { subject?: string; text?: string } | undefined,
  edited: { subject?: string; text?: string } | undefined,
): { wasEdited: boolean; finalDraft: { subject?: string; text?: string } | undefined } {
  if (!edited) return { wasEdited: false, finalDraft: undefined };
  // NON-STRING values are not an edit (verify NEW-1): the old typeof guard
  // refused them; without it a {text:{…}} sailed into the Unipile body and
  // the row error-looped hourly, un-re-editable (approve requires 'proposed')
  const subjectChanged = typeof edited.subject === "string" && edited.subject !== draft?.subject;
  const textChanged = typeof edited.text === "string" && edited.text !== draft?.text;
  const wasEdited = subjectChanged || textChanged;
  // Only the VALIDATED changed fields cross over — a blind {...draft, ...edited}
  // spread carried junk/extra keys into the record (and, before NEW-1, into
  // the provider body).
  const finalDraft = wasEdited
    ? { ...draft, ...(subjectChanged ? { subject: edited.subject } : {}), ...(textChanged ? { text: edited.text } : {}) }
    : undefined;
  return { wasEdited, finalDraft };
}
