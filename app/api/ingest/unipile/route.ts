import { NextRequest, NextResponse } from "next/server";
import { putRawObject } from "@/lib/r2";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { normalizeUnipileEvent } from "@/lib/unipile";

export const runtime = "nodejs";

/**
 * POST /api/ingest/unipile — Zone 1 entry point.
 *
 * Order of operations is contractual (SOW F1: "nothing is ever silently dropped"):
 *   1. authenticate the webhook (shared secret header)
 *   2. resolve tenant via channel_accounts (needed for R2 scoping + own-origin)
 *   3. store the VERBATIM event to R2 FIRST (idempotent key) — before dedup,
 *      so an R2 failure never strands a dedup row that would make retries
 *      answer "duplicate" for an event we never stored (review fix #1)
 *   4. dedup insert; on conflict, recover: if the crashed first attempt left
 *      dedup without message_id, continue processing instead of "duplicate"
 *   5. own-origin detection (echo-chamber guard, review fix #13)
 *   6. insert the messages row; unassigned events ALSO get an unassigned_events
 *      row for operational visibility + later reprocessing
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

  // 2. Tenant resolution (also provides identity for own-origin detection)
  const { data: account } = await db
    .from("channel_accounts")
    .select("tenant_id, identity")
    .eq("provider", "unipile")
    .eq("provider_account_id", normalized.providerAccountId)
    .eq("status", "active")
    .maybeSingle();

  // 3. Verbatim storage FIRST — the R2 key is event-id based, so retries
  //    overwrite idempotently; a failure here is safe to retry (no dedup yet).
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

  // 4. Dedup — with crash recovery (review fix #1)
  const { data: dedupRow, error: dedupErr } = await db
    .from("ingested_events")
    .insert({ provider: "unipile", provider_event_id: normalized.providerEventId })
    .select("id")
    .single();

  let dedupId: number | null = dedupRow?.id ?? null;
  if (dedupErr) {
    if (dedupErr.code !== "23505") {
      return NextResponse.json({ error: `dedup failed: ${dedupErr.message}` }, { status: 500 });
    }
    const { data: existing } = await db
      .from("ingested_events")
      .select("id, message_id")
      .eq("provider", "unipile")
      .eq("provider_event_id", normalized.providerEventId)
      .single();
    if (existing?.message_id) {
      return NextResponse.json({ status: "duplicate" }, { status: 200 });
    }
    dedupId = existing?.id ?? null; // crashed first attempt — recover below
  }

  // 5. Own-origin detection (echo-chamber guard): sender matches the account's
  //    own identity → tag at the front door, excluded from all index computation
  const identity = (account?.identity ?? {}) as { emails?: string[]; handles?: string[] };
  const ownIds = [...(identity.emails ?? []), ...(identity.handles ?? [])].map((s) =>
    s.toLowerCase(),
  );
  const isOwnOrigin =
    normalized.direction === "outbound" ||
    (normalized.sender != null && ownIds.includes(normalized.sender.toLowerCase()));

  if (!account) {
    await db.from("unassigned_events").insert({
      provider: "unipile",
      provider_account_id: normalized.providerAccountId,
      provider_event_id: normalized.providerEventId,
      raw_ref: rawRef,
      received_at: normalized.receivedAt,
    });
    return NextResponse.json({ status: "stored_unassigned", raw_ref: rawRef }, { status: 202 });
  }

  // 6. Ledger insert
  const { data: messageRow, error: msgErr } = await db
    .from("messages")
    .insert({
      tenant_id: account.tenant_id,
      channel: normalized.channel,
      thread_ref: normalized.threadRef,
      raw_ref: rawRef,
      received_at: normalized.receivedAt,
      direction: normalized.direction,
      is_own_origin: isOwnOrigin,
    })
    .select("id")
    .single();

  if (msgErr) {
    return NextResponse.json({ error: `messages insert failed: ${msgErr.message}` }, { status: 500 });
  }

  if (dedupId != null) {
    await db
      .from("ingested_events")
      .update({ tenant_id: account.tenant_id, message_id: messageRow.id })
      .eq("id", dedupId);
  }

  return NextResponse.json(
    { status: "ingested", message_id: messageRow.id, raw_ref: rawRef, own_origin: isOwnOrigin },
    { status: 201 },
  );
}
