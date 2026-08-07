import { putRawObject } from "@/lib/r2";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { isLidIdentifier, type NormalizedEvent } from "@/lib/unipile";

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

/**
 * A provider id that is safe to interpolate into a PostgREST `.or()` filter
 * string (bounty L5): the filter-grammar characters `,()` and quotes are
 * rejected outright rather than escaped — an id needing them is an id we
 * cannot join on, and skipping the reconcile (normal insert path) beats a
 * broken filter or a false match. Returns null when unusable.
 */
export function reconcileFilterValue(raw: string): string | null {
  if (!raw || raw.length > 200) return null;
  return /[,()"\\]/.test(raw) ? null : raw;
}

export interface IngestOutcome {
  status: "ingested" | "duplicate" | "stored_unassigned" | "unknown_account";
  message_id?: string;
  raw_ref?: string;
  own_origin?: boolean;
  /** X25.3: the event was our own send's echo — an existing outbound row was
   *  upgraded, no twin inserted. */
  reconciled?: boolean;
  /** X27.3: the sender is on contact_suppression — filed with its marker,
   *  dropped from the pipeline before any model call (the row says why). */
  suppressed?: string;
  warning?: string;
  /** X42.24(c): the fields the hot path's trigger needs — carried on the
   *  outcome so the ingest edge can fire the out-of-band thread extraction
   *  without a second read. */
  tenant_id?: string;
  thread_ref?: string | null;
  channel?: string;
  direction?: string;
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
  /** X42.29(b): the landing folder (the delta-sync/backfill pass it; the
   *  webhook cannot know it). First-landing wins — a moved message's folder
   *  is never rewritten (dedup skips the re-see before this is read). */
  folder?: string | null;
  /** Test seam — production defaults are the service client and the real R2. */
  deps?: {
    db?: ReturnType<typeof supabaseAdmin>;
    putRaw?: typeof putRawObject;
  };
}

export async function ingestEvent(
  normalized: NormalizedEvent,
  opts: IngestOptions = {},
): Promise<IngestOutcome> {
  const db = opts.deps?.db ?? supabaseAdmin();
  const putRaw = opts.deps?.putRaw ?? putRawObject;

  /*
   * 1. Tenant resolution — WITHOUT filtering on status, deliberately.
   *
   * This read used to carry `.eq("status","active")`, which made "known
   * account" and "active account" the same question. Combined with the
   * `requireKnownAccount` refusal below — on by default for the query-token
   * path, which is the ONLY path Unipile is actually wired to — a mailbox in
   * `needs_reconnect` had its inbound mail answered 404 and DESTROYED: no R2
   * verbatim, no unassigned_events, no dedup row, no audit. Meanwhile the
   * connection page's own alert promised "no mail is lost in the meantime".
   * Found by a bug bounty; it was the worst defect in the feature.
   *
   * Status now decides ATTRIBUTION, never existence.
   */
  const { data: account, error: lookupErr } = await db
    .from("channel_accounts")
    .select("tenant_id, identity, status, channel")
    .eq("provider", "unipile")
    .eq("provider_account_id", normalized.providerAccountId)
    .maybeSingle();

  /*
   * "COULD NOT ASK" IS NOT "DOES NOT EXIST".
   *
   * This destructured the error away, so a pooler reset or a statement timeout
   * left `account` null — and the refusal below read that as "we do not
   * recognise this account", answered 404, and destroyed the message before the
   * R2 write. Exactly the outcome the comment above says was the worst defect in
   * the feature, reached by a different route: the fix removed the status filter
   * and left the error-swallow that produces the same ending.
   *
   * A failure that is OURS must be a 500 the vendor retries, never a rejection.
   */
  if (lookupErr) throw new Error(`account lookup failed: ${lookupErr.message}`);

  // 1b. Refuse only what we genuinely do not recognise, and only for the
  //     caller holding the credential that lives in request logs.
  if (opts.requireKnownAccount && !account) {
    return { status: "unknown_account" };
  }

  /*
   * A REVOKED account is known and must not be attributed: the desk asked us to
   * stop reading it, and honouring that is the point of the button. The event is
   * still stored verbatim and lands in `unassigned_events` rather than being
   * dropped — "nothing is ever silently dropped" (SOW F1) outranks tidiness, and
   * an operator can see the vendor is still delivering after a disconnect.
   *
   * `needs_reconnect` IS attributed: the broker did not ask to leave, the
   * mailbox is still theirs, and whatever the provider manages to deliver while
   * credentials are stale is evidence they are entitled to.
   */
  const attributable = account && account.status !== "revoked" ? account : null;

  /*
   * The CHANNEL comes from the account, not from the payload.
   *
   * `detectChannel` guesses from `event.type`/`event.event`/`event.channel` and
   * defaults to "email"; Unipile's messaging discriminator is `account_type`,
   * which it never reads — so every WhatsApp and Telegram message was recorded
   * as email. That is not cosmetic: `messages.channel` is a path segment of the
   * R2 key (lib/r2.ts) and the bucket key in the unified inbox, so WhatsApp
   * verbatim filed under `.../email/` and every WhatsApp thread wore an email
   * badge. `/api/accounts` already documents this defect as its reason for
   * refusing a per-channel count — it was worked around at one consumer instead
   * of fixed at the source.
   *
   * The authoritative answer was already in the row being read. The guess stays
   * as the fallback for an event whose account we do not know.
   */
  const channel = (attributable?.channel as typeof normalized.channel | undefined) ?? normalized.channel;

  /*
   * Dedup pre-check (copilot, live 2026-08-05): the verbatim PUT used to
   * precede EVERY dedup decision, so a backfill re-run — or a vendor retry —
   * re-uploaded thousands of covered events and the rounds hit
   * FUNCTION_INVOCATION_TIMEOUT. The registry answers first now: a row with
   * a landed message, or a fresh claim, IS a duplicate — its raw is already
   * in R2. For anything new the PUT still precedes the claim (the doctrine
   * "raw before any processing" is unchanged); a STALE claim falls through
   * to the full path, where the re-PUT is idempotent and the reclaim logic
   * is untouched.
   */
  {
    const { data: prior, error: priorErr } = await db
      .from("ingested_events")
      .select("id, message_id, claimed_at")
      .eq("provider", "unipile")
      .eq("provider_event_id", normalized.providerEventId)
      .maybeSingle();
    if (priorErr) throw new Error(`dedup pre-check failed: ${priorErr.message}`);
    if (prior) {
      const claimedFresh = prior.claimed_at != null &&
        Date.now() - new Date(prior.claimed_at as string).getTime() <= CLAIM_STALE_MS;
      if (prior.message_id != null || claimedFresh) {
        return { status: "duplicate" };
      }
    }
  }

  // 2. Verbatim storage FIRST — the R2 key is event-id based, so retries
  //    overwrite idempotently; a failure here is safe to retry (no dedup yet).
  let rawRef: string;
  try {
    rawRef = await putRaw(attributable?.tenant_id ?? "unassigned", {
      channel,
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
  const identity = (attributable?.identity ?? {}) as { emails?: string[]; handles?: string[] };
  const ownIds = [...(identity.emails ?? []), ...(identity.handles ?? [])].map((s) => s.toLowerCase());
  const isOwnOrigin =
    normalized.direction === "outbound" ||
    (normalized.sender != null && ownIds.includes(normalized.sender.toLowerCase()));

  if (!attributable) {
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

  /*
   * 4.5 — the suppression gate (X27.3/X30.2): consulted at INGEST, before any
   * model call (triage/extraction run on the cron, which only claims rows
   * with processed_at null). A suppressed counterparty's message is stored
   * verbatim (step 2) and filed WITH its marker — dropped from the pipeline,
   * never from the record: nothing is ever silently dropped, and /ops can
   * count the marker.
   */
  let suppressed: string | null = null;
  if (normalized.sender && normalized.direction !== "outbound" && !isOwnOrigin) {
    // bounty #13: the gate answers for INBOUND counterparties only — an
    // outbound/own-origin message's sender is the desk itself, and a human
    // domain-suppression must never marker-process the desk's own record
    const sid = normalized.sender.toLowerCase();
    // X30.4.5: a WhatsApp @lid sender is not an email — "lid" is not a
    // domain, and a domain-scope read on it would swallow every lid sender.
    const domain = sid.includes("@") && !isLidIdentifier(sid) ? sid.split("@")[1] : null;
    const { data: supRows, error: supErr } = await db
      .from("contact_suppression")
      .select("channel_id, scope, reason")
      .eq("tenant_id", attributable.tenant_id)
      .is("cleared_at", null)
      .in("channel_id", domain ? [sid, domain] : [sid]);
    if (supErr) throw new Error(`suppression read: ${supErr.message}`);
    const hit = (supRows ?? []).find((r) => r.channel_id === sid) ??
      (domain ? (supRows ?? []).find((r) => r.channel_id === domain) : undefined);
    if (hit) suppressed = `${hit.scope}:${hit.channel_id} — ${hit.reason}`;
  }

  // 5. Ledger insert
  let warning: string | undefined;
  /*
   * X25.3 — the reconcile, or the folder shows every send twice. Unipile's
   * mail/messaging feeds deliver our OWN sent item back as an outbound event.
   * The send worker wrote first and claimed the provider ids, so when the
   * echo's id matches we UPGRADE the existing row (the echo carries the real
   * thread_ref the send could not know) rather than inserting a twin. No
   * match = the broker sent it by hand from their own client — which we want,
   * and which is not an A-Navore message.
   */
  if (normalized.direction === "outbound") {
    /*
     * The echo id rides a PostgREST .or() string verbatim — a value carrying
     * `,()` breaks the filter parse and 500s the ingest (bounty L5), and a
     * silently rewritten id could FALSE-MATCH a different row. So: usable
     * characters pass through; anything else skips the reconcile entirely and
     * the event takes the normal insert path (a recorded second row beats a
     * wrong join or a dropped message).
     */
    const echoId = reconcileFilterValue(normalized.providerEventId);
    if (echoId) {
      const { data: twin, error: twinErr } = await db
        .from("messages")
        .select("id, thread_ref")
        .eq("tenant_id", attributable.tenant_id)
        .eq("direction", "outbound")
        .not("outreach_id", "is", null)
        .or(`provider_ids->>message_id.eq.${echoId},provider_ids->>provider_id.eq.${echoId},provider_ids->>tracking_id.eq.${echoId}`)
        .limit(1)
        .maybeSingle();
      if (twinErr) throw new Error(`outbound reconcile read: ${twinErr.message}`);
      if (twin) {
        if (!twin.thread_ref && normalized.threadRef) {
          const { error: upErr } = await db
            .from("messages")
            .update({ thread_ref: normalized.threadRef })
            .eq("id", twin.id);
          if (upErr) throw new Error(`outbound reconcile update: ${upErr.message}`);
        }
        if (dedupId != null) {
          const { error: linkErr } = await db
            .from("ingested_events")
            .update({ tenant_id: attributable.tenant_id, message_id: twin.id })
            .eq("id", dedupId);
          if (linkErr) {
            warning = "dedup row not linked; a redelivery of this event may duplicate";
          }
        }
        return { status: "ingested", message_id: twin.id as string, raw_ref: rawRef, own_origin: true, reconciled: true, ...(warning ? { warning } : {}) };
      }
    }
  }

  const { data: messageRow, error: msgErr } = await db
    .from("messages")
    .insert({
      tenant_id: attributable.tenant_id,
      channel,
      thread_ref: normalized.threadRef,
      // A3: the sender rides the row — suppression, mining and the graph all
      // attribute by it, and none should need the R2 raw to do so (0070)
      sender: normalized.sender,
      raw_ref: rawRef,
      received_at: normalized.receivedAt,
      direction: normalized.direction,
      is_own_origin: isOwnOrigin,
      ...(opts.folder ? { folder: opts.folder } : {}),
      // X27.3: processed NOW, before any model call — the extraction cron only
      // claims processed_at-null rows, so a suppressed counterparty costs
      // nothing. The marker keeps the drop countable and explainable.
      ...(suppressed
        ? { processed_at: new Date().toISOString(), triage_labels: { labels: ["suppressed"], confidence: 1 } }
        : {}),
    })
    .select("id")
    .single();
  if (msgErr) throw new Error(`messages insert failed: ${msgErr.message}`);

  if (dedupId != null) {
    const { error: linkErr } = await db
      .from("ingested_events")
      .update({ tenant_id: attributable.tenant_id, message_id: messageRow.id })
      .eq("id", dedupId);
    if (linkErr) {
      // The message IS in the ledger; an unlinked dedup row means a future
      // redelivery duplicates — surfaced, not swallowed.
      warning = "dedup row not linked; a redelivery of this event may duplicate";
    }
  }

  return { status: "ingested", message_id: messageRow.id, raw_ref: rawRef, own_origin: isOwnOrigin, tenant_id: attributable.tenant_id, thread_ref: normalized.threadRef ?? null, channel, direction: normalized.direction, ...(suppressed ? { suppressed } : {}), ...(warning ? { warning } : {}) };
}
