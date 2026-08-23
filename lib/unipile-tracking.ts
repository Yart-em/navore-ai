import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authorizeIngest } from "@/lib/secret-compare";
import { applyTracking, parseReceipt, type ReceiptEvent } from "@/lib/unipile-events";
import { markUndeliverable } from "@/lib/contacts/channels";

/**
 * The receipt handler (X25.4), extracted from the route so tests EXECUTE it
 * with an injected client — the unipile-account-status.ts pattern, adopted
 * because a source scan of the route could never see a deleted filter or a
 * swallowed error.
 *
 * The flow is deliberately cheap and idempotent (X25.1): Unipile requires a
 * 200 within 30 s and retries five times with incremental backoff, so the
 * webhook thread makes no model call and no R2 write. Retries are absorbed by
 * the ledger's unique provider_event_id — a replayed event is one row, and
 * the rollup does not move twice.
 *
 * What a receipt means (X25.5) is enforced here by what this handler does NOT
 * touch: no willingness score, no relationship_notes.reliability, no
 * reply_median, no published level. Receipts get exactly one job — ordering
 * the follow-up queue. The one write beyond the ledger is the X24.1 bounce
 * loop: a bounced/failed receipt marks that address undeliverable so the send
 * worker stops re-picking it.
 */

export interface TrackingResult {
  status: number;
  body: Record<string, unknown>;
}

export async function handleTracking(
  req: NextRequest,
  dbFactory: () => SupabaseClient,
): Promise<NextResponse> {
  const auth = authorizeIngest(
    req.headers.get("x-ingest-secret"),
    req.nextUrl.searchParams.get("t"),
  );
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const ev = parseReceipt(await req.json().catch(() => null));
  // A payload we cannot read is not an error worth retrying — say so plainly
  // rather than 500ing at a vendor that will keep resending it.
  if (!ev) return NextResponse.json({ ok: true, recorded: false, reason: "unrecognised event" });

  const db = dbFactory();

  /*
   * The join (X25.2.3): mail receipts on meta->>tracking_id, chat receipts on
   * meta->>provider_message_id — different ids from different controllers.
   *
   * X52.1 — the label is READ. Every tracked send arms
   * `tracking_options.label = outreach_log.id` (lib/outreach/send.ts) and
   * Unipile echoes it back verbatim on every mail event. Until this fix the
   * handler joined mail on the provider-namespaced tracking_id ALONE: any
   * event whose id failed to byte-match the stored meta key was dropped as
   * "not a message we sent" — 200, no row, no trace — and the ledger sat at
   * zero for nineteen days (the 2026-08-07 repair re-routed 235 real receipt
   * events through here; not one landed). The label is the correlation
   * handle we chose at send time, so it resolves FIRST; the tracking_id join
   * stays as the fallback for label-less events. The label must look like a
   * uuid before it touches the id column — a junk value there is a 400 from
   * PostgREST, which must not become a 500 retry storm.
   */
  let outreach: Record<string, unknown> | null = null;
  if (ev.source === "email" && ev.label && OUTREACH_ID_RE.test(ev.label)) {
    const { data: byLabel, error: labelErr } = await db
      .from("outreach_log")
      .select("id, tenant_id, counterparty_id, meta")
      .eq("id", ev.label)
      .maybeSingle();
    if (labelErr) return NextResponse.json({ error: "lookup failed" }, { status: 500 });
    outreach = byLabel;
  }
  if (!outreach) {
    const joinColumn = RECEIPT_JOIN[ev.source];
    const { data: byJoin, error: readErr } = await db
      .from("outreach_log")
      .select("id, tenant_id, counterparty_id, meta")
      .eq(joinColumn, ev.joinId)
      .maybeSingle();
    if (readErr) return NextResponse.json({ error: "lookup failed" }, { status: 500 });
    outreach = byJoin;
  }

  let tenantId: string | null = (outreach?.tenant_id as string | undefined) ?? null;
  let messageId: string | null = null;
  let handSent = false;

  if (outreach) {
    // the outbound record for this outreach row, when it exists (pre-X25 sends
    // have none — the receipt still lands, against the outreach alone)
    const { data: msg } = await db
      .from("messages")
      .select("id")
      .eq("outreach_id", outreach.id)
      .eq("direction", "outbound")
      .limit(1)
      .maybeSingle();
    messageId = (msg?.id as string | undefined) ?? null;
  } else if (ev.source === "messaging" && ev.messageId) {
    /*
     * Acceptance #4: a message the broker typed on their OWN phone is not an
     * outreach row — but the ingest lane filed it, so the receipt joins
     * through ingested_events to that messages row. WHATSAPP_OUTBOUND_ENABLED
     * stays false; this is exactly the case that gives the chat half of the
     * record value on day one.
     */
    const { data: ing, error: ingErr } = await db
      .from("ingested_events")
      .select("tenant_id, message_id")
      .eq("provider", "unipile")
      .eq("provider_event_id", ev.messageId)
      .maybeSingle();
    if (ingErr) return NextResponse.json({ error: "lookup failed" }, { status: 500 });
    if (ing?.message_id && ing?.tenant_id) {
      tenantId = ing.tenant_id as string;
      messageId = ing.message_id as string;
      handSent = true;
    }
  }

  if (!tenantId) {
    // Not a message we sent or filed: 200, not a 500 — a retry storm helps no
    // one, and the answer must not distinguish "unknown id" from "bad auth".
    return NextResponse.json({ ok: true, recorded: false, reason: "not a message we sent" });
  }

  // The ledger of record. provider_event_id is unique — a vendor replay hits
  // 23505 and is reported as the dedup it is, never counted twice.
  const { error: insErr } = await db.from("message_receipts").insert({
    tenant_id: tenantId,
    message_id: messageId,
    outreach_id: (outreach?.id as string | undefined) ?? null,
    channel: ev.channel,
    kind: ev.kind,
    occurred_at: ev.at,
    url: ev.url,
    ip: ev.ip,
    user_agent: ev.userAgent,
    label: ev.label,
    provider_event_id: ev.providerEventId,
  });
  if (insErr) {
    if (insErr.code === "23505") {
      // A replay. The LEDGER already has the row — but a previous delivery may
      // have died between the insert and the rollup (bounty L1: insert ok →
      // rollup 500 → retry deduped → the fast path missed the event forever).
      // Reapply: applyTracking's seen-array makes a true replay a no-op, so
      // this heals the gap and never double-counts.
      if (outreach) {
        const { error: upErr } = await db
          .from("outreach_log")
          .update({ meta: applyTracking(outreach.meta as Record<string, unknown> | null, ev) })
          .eq("id", outreach.id)
          .eq("tenant_id", outreach.tenant_id);
        if (upErr) return NextResponse.json({ error: "rollup failed" }, { status: 500 });
      }
      return NextResponse.json({ ok: true, recorded: true, dedup: true, kind: ev.kind });
    }
    return NextResponse.json({ error: "receipt write failed" }, { status: 500 });
  }

  // The denormalised fast path (kept: earliest/latest + counts, retry-safe).
  if (outreach) {
    const { error: upErr } = await db
      .from("outreach_log")
      .update({ meta: applyTracking(outreach.meta as Record<string, unknown> | null, ev) })
      .eq("id", outreach.id)
      .eq("tenant_id", outreach.tenant_id);
    if (upErr) return NextResponse.json({ error: "rollup failed" }, { status: 500 });
  }

  // X25.5/#6 — the bounce loop closes the X24.1 quality circle: a dead
  // address stops being re-picked. Only ever on bounced/failed, only ever the
  // address the outreach actually went to, and ONLY inside the receipt's own
  // tenant (service role bypasses RLS — the tenant filter IS the boundary,
  // bounty L3).
  let undeliverableMarked = false;
  if ((ev.kind === "bounced" || ev.kind === "failed") && outreach) {
    const to = (outreach.meta as { to?: string } | null)?.to;
    const companyId = outreach.counterparty_id as string | null;
    if (to && companyId) {
      const { data: contacts, error: cErr } = await db
        .from("contacts")
        .select("id, channel_ids")
        .eq("company_id", companyId)
        .eq("tenant_id", outreach.tenant_id)
        .limit(50);
      if (cErr) return NextResponse.json({ error: "contact read failed" }, { status: 500 });
      for (const c of contacts ?? []) {
        const next = markUndeliverable(c.channel_ids as never, to, `x25-receipt-${ev.kind}`);
        if (!next) continue;
        const { error: wErr } = await db
          .from("contacts")
          .update({ channel_ids: next })
          .eq("id", c.id);
        if (wErr) return NextResponse.json({ error: "contact write failed" }, { status: 500 });
        undeliverableMarked = true;
      }
    }
  }

  return NextResponse.json({
    ok: true, recorded: true, kind: ev.kind,
    ...(handSent ? { hand_sent: true } : {}),
    ...(undeliverableMarked ? { undeliverable_marked: true } : {}),
  });
}

/** The join column per source, spelled out so a wrong-key join fails to
 *  compile rather than silently matching nothing (X25.2.3). */
export const RECEIPT_JOIN: Record<ReceiptEvent["source"], string> = {
  email: "meta->>tracking_id",
  messaging: "meta->>provider_message_id",
};

/** X52.1: `tracking_options.label` is the outreach_log.id — a uuid. Anything
 *  else never reaches the id column (a 400 there would 500 into a retry
 *  storm); a non-uuid label just falls through to the tracking_id join. */
const OUTREACH_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
