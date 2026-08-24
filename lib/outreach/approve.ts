import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { appendAuditLog } from "@/lib/audit";
import { recordOutboundMessage, draftGeneratedBy, decideApprovalEdit } from "@/lib/outreach/record";

/**
 * The human gate (SOW F5 draft-first), extracted from
 * app/api/outreach/approve/route.ts so tests EXECUTE it with an injected
 * client (the lib/unipile-tracking.ts pattern — a source scan of the route
 * could never see a deleted status guard or a swallowed error).
 *
 * Approving flips a proposed draft to approved; the actual send is a separate
 * worker step that only ever touches approved rows. The approver is recorded —
 * every outbound message has a named human behind it.
 * X25.3 adds the second terminal action: rejecting, with the same named
 * human, the same audit, and the draft recorded (R2 + messages) rather than
 * discarded.
 *
 * X55.11: the status this gate accepts is `proposed` — the ONE vocabulary
 * (proposed → approved → sending). MCP queue_message once inserted
 * "pending_approval", a state nothing here accepted; every desk-queued draft
 * was a dead row until the vocabulary fix.
 */

const Body = z.object({
  outreach_id: z.string().uuid(),
  user_id: z.string().uuid(), // the human gate — recorded, per SOW F5
  /** X25.3: reject is a terminal state, recorded with its draft — the folder
   *  shows what was never said, and why. */
  action: z.enum(["approve", "reject"]).default("approve"),
  reason: z.string().max(500).optional(),
  /** X25.3: the human's edit of the approved draft. When its text differs
   *  from the proposed draft it becomes meta.final_draft (what the send
   *  worker sends) and the row is marked edited_by_human — approved-body ≠
   *  sent-body is the most valuable training signal the system produces. */
  edited: z.record(z.string(), z.unknown()).optional(),
});

export async function handleApprove(
  req: NextRequest,
  dbFactory: () => SupabaseClient,
): Promise<NextResponse> {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "outreach_id + user_id required" }, { status: 400 });
  }
  const { outreach_id, user_id, action, reason, edited } = parsed.data;

  const db = dbFactory();
  // The merge base: meta.draft is the proposal; overwriting it would erase
  // what the human was shown (and, for reject, what the record must keep).
  const { data: current, error: readErr } = await db
    .from("outreach_log")
    .select("id, tenant_id, contact_id, meta, status")
    .eq("id", outreach_id)
    .maybeSingle();
  if (readErr) return NextResponse.json({ error: readErr.message }, { status: 500 });
  if (!current || current.status !== "proposed") {
    return NextResponse.json({ error: "no proposed outreach with that id" }, { status: 404 });
  }
  const meta = (current.meta as Record<string, unknown> | null) ?? {};
  const draft = meta.draft as { subject?: string; text?: string } | undefined;

  if (action === "reject") {
    const now = new Date().toISOString();
    const { data, error } = await db
      .from("outreach_log")
      .update({
        status: "rejected",
        meta: { ...meta, rejected_by: user_id, rejected_at: now, rejected_reason: reason ?? null },
      })
      .eq("id", outreach_id)
      .eq("status", "proposed")
      .select("id, status");
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    if (!data?.length) {
      return NextResponse.json({ error: "no proposed outreach with that id" }, { status: 404 });
    }
    // X25.3: a draft the desk chose NOT to send is part of the audit story of
    // a negotiation and costs nothing to keep — record it like a sent one.
    let message_id: string | null = null;
    if (draft?.text) {
      try {
        message_id = (await recordOutboundMessage(db, {
          tenantId: current.tenant_id as string,
          outreachId: outreach_id,
          contactId: (current.contact_id as string | null) ?? null,
          // X55.3: the reject record carries the proposal's OWN channel (a
          // WA-queued draft, meta.channel per X55.11, was never an email one).
          channel: meta.channel === "whatsapp" ? "whatsapp" : "email",
          proposed: { subject: draft.subject, text: draft.text },
          sent: null,
          providerIds: null,
          generatedBy: draftGeneratedBy(draft),
          editedByHuman: false,
          terminal: "rejected",
          at: now,
        })).messageId;
      } catch (e) {
        return NextResponse.json({ error: `rejected, but the record failed: ${(e as Error).message}` }, { status: 500 });
      }
    }
    await appendAuditLog(db, "outreach:reject", { outreach_id, user_id, reason: reason ?? null });
    return NextResponse.json({ status: "ok", outreach: data[0], message_id, note: "rejected — terminal, recorded with its draft" });
  }

  // approve — with the optional human edit captured (X25.3, bounty M2: the
  // decision is per-field and the final draft MERGES, so a subject-only edit
  // lands and a text-only edit keeps the crafted subject)
  const editedDraft = edited as { subject?: string; text?: string } | undefined;
  const { wasEdited, finalDraft } = decideApprovalEdit(draft, editedDraft);
  const { data, error } = await db
    .from("outreach_log")
    // 0064: approved_at is what the flows funnel dates stage 7 from — the
    // audit row's tenant_id is NULL by design and useless for that
    .update({
      status: "approved",
      approved_by: user_id,
      approved_at: new Date().toISOString(),
      meta: {
        ...meta,
        ...(wasEdited ? { final_draft: finalDraft, edited_by_human: true } : {}),
      },
    })
    .eq("id", outreach_id)
    .eq("status", "proposed")
    .select("id, status, approved_by");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data?.length) {
    return NextResponse.json({ error: "no proposed outreach with that id" }, { status: 404 });
  }

  await appendAuditLog(db, "outreach:approve", { outreach_id, user_id, edited_by_human: wasEdited });
  return NextResponse.json({
    status: "ok",
    outreach: data[0],
    edited_by_human: wasEdited,
    note: wasEdited
      ? "approved with a human edit — the edit is what the send worker sends; both bodies are recorded at send"
      : "approved — a send worker only touches approved rows",
  });
}
