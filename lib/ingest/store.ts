import { putRawObject } from "@/lib/r2";
import { supabaseAdmin } from "@/lib/supabase-admin";
import type { NormalizedEvent } from "@/lib/unipile";

/**
 * The ingest persistence path, shared by the webhook and the backfill worker.
 * Order is contractual (SOW F1: nothing is ever silently dropped):
 *   1. resolve tenant via channel_accounts
 *   2. store the VERBATIM event to R2 FIRST (idempotent key)
 *   3. dedup insert; on conflict, CLAIM the row atomically (review fix #1)
 *   4. own-origin detection (echo-chamber guard)
 *   5. insert the messages row (or unassigned_events when no tenant claims it)
 *
 * Same function, same dedup — a backfilled year and a live webhook can never
 * double-write: the provider_event_id registry decides.
 */

const CLAIM_STALE_MS = 3600_000;

export interface IngestOutcome {
  status: "ingested" | "duplicate" | "stored_unassigned" | "unknown_account";
  message_id?: string;
  raw_ref?: string;
  own_origin?: boolean;
  warning?: string;
}

export interface IngestOptions {
  /**
   * Refuse an event whose account we do not recognise, BEFORE anything is
   * written — no R2 object, no dedup row.
   *
   * Off by default, because the default caller is trusted and step 2's whole
   * point is that nothing is ever silently dropped: an event for an account we
   * have not finished connecting is still evidence, and it is kept.
   *
   * On for the query-token path (`?t=`). That credential rides in a URL and is
   * therefore recorded in Vercel's and Unipile's request logs, so it is the one
   * caller that might be a stranger — and store-first would let a stranger fill
   * the object store with junk and read a 202 "success" while doing it. With
   * this on, an attacker must already know a valid opaque provider_account_id
   * before they can cost us a single byte.
   */
  requireKnownAccount?: boolean;
}

export async function ingestEvent(
  normalized: NormalizedEvent,
  opts: IngestOptions = {},
): Promise<IngestOutcome> {
  const db = supabaseAdmin();

  // 1. Tenant resolution (also provides identity for own-origin detection)
  const { data: account } = await db
    .from("channel_accounts")
    .select("tenant_id, identity")
    .eq("provider", "unipile")
    .eq("provider_account_id", normalized.providerAccountId)
    .eq("status", "active")
    .maybeSingle();

  // 1b. The one place an event is refused before storage — and only for a
  //     caller that authenticated with the logged query token. See IngestOptions.
  if (opts.requireKnownAccount && !account) {
    return { status: "unknown_account" };
  }

  // 2. Verbatim storage FIRST — the R2 key is event-id based, so retries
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
    throw new Error(`raw storage failed: ${(e as Error).message}`);
  }

  // 3. Dedup — with crash recovery via an atomic claim (see the route's long
  //    comment: a plain read is a race under concurrent delivery).
  const { data: dedupRow, error: dedupErr } = await db
    .from("ingested_events")
    .insert({ provider: "unipile", provider_event_id: normalized.providerEventId })
    .select("id")
    .single();

  let dedupId: number | null = dedupRow?.id ?? null;
  if (dedupErr) {
    if (dedupErr.code !== "23505") throw new Error(`dedup failed: ${dedupErr.message}`);
    const staleBefore = new Date(Date.now() - CLAIM_STALE_MS).toISOString();
    const { data: claimed, error: claimErr } = await db
      .from("ingested_events")
      .update({ claimed_at: new Date().toISOString() })
      .eq("provider", "unipile")
      .eq("provider_event_id", normalized.providerEventId)
      .is("message_id", null)
      .or(`claimed_at.is.null,claimed_at.lt.${staleBefore}`)
      .select("id")
      .maybeSingle();
    if (claimErr) throw new Error(`dedup claim failed: ${claimErr.message}`);
    if (!claimed) return { status: "duplicate" };
    dedupId = claimed.id;
  }

  // 4. Own-origin detection (echo-chamber guard)
  const identity = (account?.identity ?? {}) as { emails?: string[]; handles?: string[] };
  const ownIds = [...(identity.emails ?? []), ...(identity.handles ?? [])].map((s) => s.toLowerCase());
  const isOwnOrigin =
    normalized.direction === "outbound" ||
    (normalized.sender != null && ownIds.includes(normalized.sender.toLowerCase()));

  if (!account) {
    // Plain insert + explicit 23505, not ON CONFLICT: the backing index is
    // partial and Postgres cannot infer it (migration 0007 note).
    const { error: unassignedErr } = await db.from("unassigned_events").insert({
      provider: "unipile",
      provider_account_id: normalized.providerAccountId,
      provider_event_id: normalized.providerEventId,
      raw_ref: rawRef,
      received_at: normalized.receivedAt,
    });
    if (unassignedErr && unassignedErr.code !== "23505") {
      throw new Error(`unassigned insert failed: ${unassignedErr.message}`);
    }
    return { status: "stored_unassigned", raw_ref: rawRef };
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
      is_own_origin: isOwnOrigin,
    })
    .select("id")
    .single();
  if (msgErr) throw new Error(`messages insert failed: ${msgErr.message}`);

  let warning: string | undefined;
  if (dedupId != null) {
    const { error: linkErr } = await db
      .from("ingested_events")
      .update({ tenant_id: account.tenant_id, message_id: messageRow.id })
      .eq("id", dedupId);
    if (linkErr) {
      // The message IS in the ledger; an unlinked dedup row means a future
      // redelivery duplicates — surfaced, not swallowed.
      warning = "dedup row not linked; a redelivery of this event may duplicate";
    }
  }

  return { status: "ingested", message_id: messageRow.id, raw_ref: rawRef, own_origin: isOwnOrigin, ...(warning ? { warning } : {}) };
}
