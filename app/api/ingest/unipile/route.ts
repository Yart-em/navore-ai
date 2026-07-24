import { NextRequest, NextResponse } from "next/server";
import { putRawObject } from "@/lib/r2";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { normalizeUnipileEvent } from "@/lib/unipile";

export const runtime = "nodejs";

/**
 * POST /api/ingest/unipile — Zone 1 entry point.
 *
 * Order of operations is contractual (SOW F1/F2):
 *   1. authenticate the webhook (shared secret header)
 *   2. dedup on provider event id (idempotent retries are safe)
 *   3. resolve tenant via channel_accounts
 *   4. store the VERBATIM event to R2 — before any processing
 *   5. insert the messages row (raw_ref pointing at the verbatim object)
 *
 * Unknown accounts are NOT dropped: their raw payload is stored under
 * raw/unassigned/ and we return 202 — nothing is ever silently lost.
 *
 * Deliberately NOT here (later phases, per trust zones):
 *   - injection screening / triage / extraction (Zone 2 workers read from here)
 *   - contact resolution (extraction pipeline enriches contact_id later)
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "INGEST_WEBHOOK_SECRET not configured" }, { status: 500 });
  }
  if (req.headers.get("x-ingest-secret") !== secret) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const event = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!event || typeof event !== "object") {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  const normalized = normalizeUnipileEvent(event);
  const db = supabaseAdmin();

  // 2. Idempotency: first writer wins; retries and redeliveries are no-ops.
  const { data: dedupRow, error: dedupErr } = await db
    .from("ingested_events")
    .insert({ provider: "unipile", provider_event_id: normalized.providerEventId })
    .select("id")
    .single();

  if (dedupErr) {
    if (dedupErr.code === "23505") {
      return NextResponse.json({ status: "duplicate" }, { status: 200 });
    }
    return NextResponse.json({ error: `dedup failed: ${dedupErr.message}` }, { status: 500 });
  }

  // 3. Tenant resolution
  const { data: account } = await db
    .from("channel_accounts")
    .select("tenant_id")
    .eq("provider", "unipile")
    .eq("provider_account_id", normalized.providerAccountId)
    .eq("status", "active")
    .maybeSingle();

  // 4. Verbatim storage BEFORE any further processing
  let rawRef: string;
  try {
    rawRef = await putRawObject(account?.tenant_id ?? "unassigned", {
      channel: normalized.channel,
      providerEventId: normalized.providerEventId,
      receivedAt: normalized.receivedAt,
      raw: normalized.raw,
    });
  } catch (e) {
    return NextResponse.json({ error: `raw storage failed: ${(e as Error).message}` }, { status: 502 });
  }

  if (!account) {
    return NextResponse.json(
      { status: "stored_unassigned", raw_ref: rawRef },
      { status: 202 },
    );
  }

  // 5. Ledger insert
  const { data: messageRow, error: msgErr } = await db
    .from("messages")
    .insert({
      tenant_id: account.tenant_id,
      channel: normalized.channel,
      thread_ref: normalized.threadRef,
      raw_ref: rawRef,
      received_at: normalized.receivedAt,
      direction: normalized.direction,
    })
    .select("id")
    .single();

  if (msgErr) {
    return NextResponse.json({ error: `messages insert failed: ${msgErr.message}` }, { status: 500 });
  }

  await db
    .from("ingested_events")
    .update({ tenant_id: account.tenant_id, message_id: messageRow.id })
    .eq("id", dedupRow.id);

  return NextResponse.json(
    { status: "ingested", message_id: messageRow.id, raw_ref: rawRef },
    { status: 201 },
  );
}
