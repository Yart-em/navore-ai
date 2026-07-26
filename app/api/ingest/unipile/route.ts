import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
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
 *   4. dedup insert; on conflict, CLAIM the row — if a crashed first attempt
 *      left dedup without message_id, take it over; if another request holds a
 *      live claim, answer "duplicate" instead of racing it
 *   5. own-origin detection (echo-chamber guard, review fix #13)
 *   6. insert the messages row; unassigned events ALSO get an unassigned_events
 *      row for operational visibility + later reprocessing
 */

/**
 * How long a claim on a dedup row stays valid. Past this with message_id still
 * NULL, the claimer is presumed dead and the event is re-claimable. Matches the
 * extraction worker's claim window so the two failure models are the same shape.
 */
const CLAIM_STALE_MS = 3600_000;

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "INGEST_WEBHOOK_SECRET not configured" }, { status: 500 });
  }
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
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

  // 4. Dedup — with crash recovery via an atomic claim.
  //
  // The recovery path used to be a plain read: "does the existing row have a
  // message_id? no → the first attempt must have crashed, carry on." Under two
  // simultaneous deliveries of the same event that is a race, and both sides
  // lose it — the winner of the insert has not written its messages row yet, so
  // the loser reads message_id NULL, concludes "crashed", and inserts a second
  // messages row for the same event. The dedup registry then points at one of
  // the two and the other is an orphan in the ledger forever.
  //
  // So the recovery is a CLAIM: a single UPDATE ... WHERE message_id IS NULL
  // AND the claim is unheld-or-stale, RETURNING the row. Postgres serialises
  // concurrent updates of the same row, so exactly one request sees a returned
  // row and the other sees none.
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
    if (claimErr) {
      return NextResponse.json({ error: `dedup claim failed: ${claimErr.message}` }, { status: 500 });
    }
    if (!claimed) {
      // Either it is fully ingested, or another request is ingesting it right
      // now. Both are "already handled" from the provider's point of view.
      return NextResponse.json({ status: "duplicate" }, { status: 200 });
    }
    dedupId = claimed.id;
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
    // The operator queue must not grow a row per provider retry. Plain insert
    // + explicit 23505, not ON CONFLICT: the backing index is partial
    // (`where provider_event_id is not null`, migration 0007) and Postgres
    // cannot infer a partial index without restating its predicate — the same
    // 42P10 that silently killed the vessel_aliases merge queue.
    const { error: unassignedErr } = await db.from("unassigned_events").insert({
      provider: "unipile",
      provider_account_id: normalized.providerAccountId,
      provider_event_id: normalized.providerEventId,
      raw_ref: rawRef,
      received_at: normalized.receivedAt,
    });
    if (unassignedErr && unassignedErr.code !== "23505") {
      return NextResponse.json(
        { error: `unassigned insert failed: ${unassignedErr.message}` },
        { status: 500 },
      );
    }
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

  let dedupLinked = true;
  if (dedupId != null) {
    const { error: linkErr } = await db
      .from("ingested_events")
      .update({ tenant_id: account.tenant_id, message_id: messageRow.id })
      .eq("id", dedupId);
    if (linkErr) {
      // The message IS in the ledger, so this is not a failed ingest and must
      // not be reported as one — a 500 here would tell the provider to retry
      // something that already succeeded. But an unlinked dedup row means a
      // future redelivery of this event would be treated as new, so it is
      // surfaced rather than swallowed.
      dedupLinked = false;
      console.error(
        `ingest: messages row ${messageRow.id} written but dedup row ${dedupId} not linked: ${linkErr.message}`,
      );
    }
  }

  return NextResponse.json(
    {
      status: "ingested",
      message_id: messageRow.id,
      raw_ref: rawRef,
      own_origin: isOwnOrigin,
      ...(dedupLinked ? {} : { warning: "dedup row not linked; a redelivery of this event may duplicate" }),
    },
    { status: 201 },
  );
}
