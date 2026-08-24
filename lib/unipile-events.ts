/**
 * Unipile's OTHER webhook feeds: account status, and the delivery receipts
 * (mail tracking + messaging read/delivered).
 *
 * They must not share `/api/ingest/unipile`. That endpoint normalises whatever
 * it receives into a `messages` row, and neither of these carries a message: a
 * status event has no id and no body, so `normalizeUnipileEvent` falls back to a
 * content hash and writes an empty-bodied row, which the extraction cron then
 * spends a model call reading. You would be paying to extract shipping facts
 * from "account 12345 changed status".
 *
 * Both are still worth having, which is why they get endpoints of their own:
 *
 *   - **Account status** answers "did a broker's mailbox quietly die?". Without
 *     it a expired Google token looks exactly like a slow week — the only
 *     symptom is a traffic counter that stops moving, and nobody watches a
 *     number for absence.
 *   - **Receipts** answer "has the owner opened the proposal yet?" (mail) and
 *     "did the blue tick land?" (messaging) — the difference between a
 *     considered follow-up and a blind one. X25.4 makes them a ledger.
 */

/** What Unipile says, reduced to what `channel_accounts.status` should become. */
export type AccountStatus = "active" | "needs_reconnect" | "revoked";

/**
 * What a VENDOR webhook is permitted to write. `revoked` is deliberately absent:
 * it encodes a human decision, and the account feed authenticates with a token
 * that lives in request logs (see lib/secret-compare.ts). A credential that can
 * be read out of a log must not be able to switch a desk's mailbox off.
 */
export type VendorWritableStatus = Exclude<AccountStatus, "revoked">;

/**
 * Unipile's account-status vocabulary → ours.
 *
 * Anything unrecognised maps to null and changes NOTHING. A status webhook that
 * guessed would be a remote kill switch for a working mailbox: one unexpected
 * string and a desk stops ingesting with no explanation. Silence is the safe
 * default here, and the route records the unknown value so the gap is visible.
 */
export function mapAccountStatus(raw: string): AccountStatus | null {
  const s = raw.trim().toUpperCase();
  if (!s) return null;
  // Healthy again — includes the reconnect case, which must restore ingestion.
  if (["OK", "CONNECTED", "RECONNECTED", "CREATION_SUCCESS", "SYNC_SUCCESS"].includes(s)) {
    return "active";
  }
  // The broker must re-authenticate. Not `revoked`: they did not ask to leave,
  // and the row must come back to life on its own when they fix it.
  if (["CREDENTIALS", "PERMISSIONS", "ERROR", "STOPPED", "EXPIRED"].includes(s)) {
    return "needs_reconnect";
  }
  /*
   * Gone at the provider — and STILL `needs_reconnect`, never `revoked`.
   *
   * This returned `revoked` on the reasoning that it is "the same terminal state
   * the disconnect button writes, so one meaning, one value". The two meanings
   * were exactly the problem. `revoked` is what justifies the never-revive rule
   * one layer up ("disconnect is a deliberate human act"), and it is what makes
   * `lib/ingest/store.ts` refuse to attribute inbound mail. Reaching it from a
   * vendor string meant a phone going offline could:
   *   - stop a desk's ingestion,
   *   - remove the row from every UI (nothing renders `revoked`),
   *   - refuse the later CONNECTED that would have fixed it,
   *   - and write an audit reason claiming the desk did it.
   *
   * A vendor can only ever tell us a mailbox NEEDS ATTENTION. Only a human
   * pressing Disconnect writes `revoked`, and only our own DELETE route does it.
   */
  if (["DELETED", "REMOVED", "DISCONNECTED"].includes(s)) return "needs_reconnect";
  return null;
}

export interface AccountStatusEvent {
  accountId: string;
  rawStatus: string;
  status: AccountStatus | null;
}

export function parseAccountStatus(body: unknown): AccountStatusEvent | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const accountId = b.account_id ?? b.accountId;
  if (typeof accountId !== "string" || !accountId) return null;
  const raw = b.status ?? b.type ?? b.event ?? b.message;
  const rawStatus = typeof raw === "string" ? raw : "";
  return { accountId, rawStatus, status: mapAccountStatus(rawStatus) };
}

/* ───────────────────── delivery receipts (X25) ───────────────────── */

export type ReceiptKind = "delivered" | "opened" | "clicked" | "read" | "bounced" | "failed";

export interface ReceiptEvent {
  kind: ReceiptKind;
  /**
   * The handle this receipt joins on (X25.2.3): mail receipts join
   * `outreach_log.meta->>tracking_id`, chat receipts join
   * `meta->>provider_message_id`. They are different ids from different
   * controllers — joining mail on the chat key was defect three.
   */
  joinId: string;
  /** Which controller delivered the event — decides the join key above. */
  source: "email" | "messaging";
  /** Chat receipts carry the provider message id — the hand-sent fallback
   *  join via ingested_events (acceptance #4: the broker's own-phone sends
   *  get receipts too, with WHATSAPP_OUTBOUND_ENABLED still false). */
  messageId: string | null;
  /** The ledger's dedup key: Unipile's event_id (mail). Messaging payloads
   *  carry NO event_id (docs-verified 2026-07-30), so one is synthesized from
   *  what a vendor retry repeats — message, event and timestamp. */
  providerEventId: string;
  /** The vendor's event time (occurred_at); ours is the row's received_at. */
  at: string;
  url: string | null;
  /** Recipient IP + UA — personal data (X25.7): diagnostics only, never the
   *  market plane, never a geolocation guess, purged with the tenant. */
  ip: string | null;
  userAgent: string | null;
  label: string | null;
  /** messaging account_type lowercased (whatsapp | linkedin | telegram | …). */
  channel: string;
}

/**
 * The NAME-level receipt vocabulary (X55.12) — the ingest edge's reroute gate.
 *
 * Exactly the event-name families `parseReceipt` below can turn into a
 * receipt: the mail_tracking feed (opens, clicks, bounces, delivery failures)
 * and the messaging feed's read/delivered/failed. An event whose name is in
 * this vocabulary is a RECEIPT and must reach the tracking handler even when
 * its payload is too thin to parse there — a bounce without a tracking_id is
 * still delivery truth, and it is NEVER a message-ingest row. (The X55.12
 * defect: the ingest route rerouted opens/clicks only, so bounce/fail events
 * fell through to `ingestEvent` and landed as sender-null inbound messages.)
 *
 * This mirrors parseReceipt's family gates, and the x55-12 test pins the two
 * in agreement over the enumerated vocabulary: if one moves without the
 * other, the reroute and the parser disagree — precisely the defect class
 * this split exists to close.
 */
export function isReceiptEventName(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length === 0) return false;
  const s = raw.toLowerCase();
  // The messaging feed: read/delivered/failed are receipts. message_received
  // is the ingest route's OWN event (pointing the messaging source at this
  // handler delivers it here too — double-processing it would write phantom
  // receipts), and reactions/edits/deletes are not receipts either.
  if (s.startsWith("message_")) {
    return s === "message_read" || s === "message_delivered" || s === "message_failed";
  }
  // The mail feed — exactly the shapes parseReceipt maps to a kind. A bare
  // "open"-containing name is NOT enough ("open_rate_report",
  // "conversation_reopened" are not receipts — the L2c guard): the mail_
  // prefix anchors the family.
  if (s.includes("click") || s.includes("bounce") || s.includes("fail")) return true;
  if (s === "opened") return true;
  return s.startsWith("mail_") && s.includes("open");
}

/**
 * Parse a receipt from EITHER Unipile feed this route serves (docs-verified
 * 2026-07-30, docs/tracking-email + docs/new-messages-webhook):
 *
 *   mail_tracking → {event: "mail_opened"|"mail_link_clicked", event_id,
 *                    tracking_id, date, email_id, account_id, ip, user_agent,
 *                    url, label, custom_domain}
 *   messaging     → {event: "message_read"|"message_delivered"|…, account_id,
 *                    account_type, chat_id, message_id, sender, attendees,
 *                    timestamp}  — NO event_id
 *
 * What is NOT a receipt returns null: message_received belongs to the ingest
 * route (pointing this handler at the messaging source delivers it here too —
 * double-processing it would write phantom receipts), reactions/edits/deletes
 * are not receipts either. Bounce/failure strings are mapped by shape, never
 * guessed into a different kind: the ledger's kinds include them (X25.5), so
 * the mechanism that closes the X24.1 loop exists whatever the vendor's exact
 * future spelling.
 */
export function parseReceipt(body: unknown): ReceiptEvent | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const rawEvent = typeof b.event === "string" ? b.event : "";
  if (!rawEvent) return null;

  // ── mail_tracking ──
  // Documented spellings are mail_opened / mail_link_clicked; pre-X25 payloads
  // in our own tests used link_clicked/opened — mapped by shape, while a bare
  // "delivered" (not a documented event name) stays unrecognised. The gate is
  // deliberately tight: message_-prefixed events belong to the MESSAGING
  // branch (a "message_failed" hitting the mail gate is silently undeliverable
  // — bounty L2a), and "open" only counts as the documented families
  // ("open_rate_report"/"conversation_reopened" are not receipts — L2c).
  const s = rawEvent.toLowerCase();
  const isMail = !s.startsWith("message_") && (
    s.startsWith("mail_") || s.includes("click") || s.includes("bounce") || s.includes("fail") ||
    s === "opened" || s.startsWith("mail_open")
  );
  if (isMail) {
    const kind: ReceiptKind | null = s.includes("click") ? "clicked"
      : s.includes("bounce") ? "bounced"
      : s.includes("fail") ? "failed"
      : (s === "opened" || s.includes("open")) ? "opened"
      : null;
    if (!kind) return null;
    // tracking_id is THE join key (X25.2.3); the rest are pre-X25 payload tolerance
    const joinId = b.tracking_id ?? b.message_id ?? b.email_id;
    if (typeof joinId !== "string" || !joinId) return null;
    const at = parseEventTime(b.date ?? b.timestamp);
    // The fallback dedup key must be REPEAT-STABLE: key on the raw timestamp
    // a retry echoes verbatim, never on the parsed time — an unparseable one
    // falls back to now() and a retry would mint a fresh key (and a duplicate
    // receipt) every delivery.
    const rawTs = rawScalar(b.date ?? b.timestamp);
    const eventId = typeof b.event_id === "string" && b.event_id
      ? b.event_id
      : `mail:${joinId}:${rawEvent}:${rawTs}`;
    return {
      kind, joinId, source: "email", messageId: null,
      providerEventId: eventId, at,
      url: typeof b.url === "string" ? b.url : null,
      ip: typeof b.ip === "string" ? b.ip : null,
      userAgent: typeof b.user_agent === "string" ? b.user_agent : null,
      label: typeof b.label === "string" ? b.label : null,
      channel: "email",
    };
  }

  // ── messaging ──
  const msg = rawEvent.toLowerCase();
  if (msg === "message_read" || msg === "message_delivered" || msg === "message_failed") {
    const messageId = b.message_id;
    if (typeof messageId !== "string" || !messageId) return null;
    const at = parseEventTime(b.timestamp ?? b.date);
    // No event_id exists in messaging payloads (docs-verified) — the key is
    // what a retry repeats: message, event, and the RAW timestamp (the parsed
    // time falls back to now() on garbage, which would mint a fresh key per
    // delivery; "no-ts" degrades to one row per message+event, the honest
    // granularity for at-least-once delivery without an event id).
    const rawTs = rawScalar(b.timestamp ?? b.date);
    return {
      kind: msg === "message_read" ? "read" : msg === "message_delivered" ? "delivered" : "failed",
      joinId: messageId, source: "messaging", messageId,
      providerEventId: `msg:${messageId}:${msg}:${rawTs}`,
      at,
      url: null, ip: null, userAgent: null, label: null,
      channel: typeof b.account_type === "string" ? b.account_type.toLowerCase() : "whatsapp",
    };
  }

  return null; // message_received (the ingest route's), reactions, edits, deletes
}

/** The dedup key's timestamp segment: strings verbatim; finite numbers
 *  stringified (a retry repeats the same number — occurred_at still falls
 *  back to now() for non-strings, named, because epoch units are a guess);
 *  anything else is the documented "no-ts" degradation. */
function rawScalar(raw: unknown): string {
  if (typeof raw === "string" && raw) return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return "no-ts";
}

function parseEventTime(raw: unknown): string {
  const s = typeof raw === "string" ? raw : null;
  const parsed = s ? new Date(s) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
}

/** Pre-X25 name kept as a thin alias over the mail branch, so a stale import
 *  fails at the type level rather than silently mis-parsing. */
export type TrackingKind = "opened" | "clicked";
export interface TrackingEvent {
  kind: ReceiptKind;
  providerMessageId: string;
  at: string;
  url: string | null;
}
export function parseTracking(body: unknown): TrackingEvent | null {
  const ev = parseReceipt(body);
  if (!ev || ev.source !== "email") return null;
  if (ev.kind !== "opened" && ev.kind !== "clicked") return null;
  return { kind: ev.kind, providerMessageId: ev.joinId, at: ev.at, url: ev.url };
}

/**
 * Fold a receipt into an outreach row's `meta` — the denormalised fast path.
 * The ledger of record is `message_receipts` (0069); this rollup answers
 * "did they open" for ONE row without a join.
 *
 * Counts and firsts, never a per-open log: "opened 4 times, first at 09:12" is
 * what a broker acts on, and an array of timestamps in a jsonb column grows
 * without bound. FIRST open is kept rather than last, because the question is
 * "how long did they sit on it", and last-open answers a different one.
 */
const COUNT_KEY: Record<ReceiptKind, string> = {
  opened: "opens", clicked: "clicks", read: "reads",
  delivered: "deliveries", bounced: "bounces", failed: "failures",
};

export function applyTracking(
  meta: Record<string, unknown> | null,
  ev: { kind: ReceiptKind; at: string; url?: string | null },
): Record<string, unknown> {
  const base = meta ?? {};
  const t = (base.tracking ?? {}) as Record<string, unknown>;
  const countKey = COUNT_KEY[ev.kind];
  const firstKey = `first_${ev.kind}_at`;
  /*
   * Vendor retries resend the SAME event, and `prev + 1` counted each one. The
   * open count is what a broker times a follow-up on, so it must not be
   * inflatable by a redelivery — every 500 from this route (or any at-least-once
   * delivery) produced one. (The ledger of record dedups on the stronger
   * provider_event_id; this rollup keys on kind+timestamp, what a retry repeats
   * even across a resend carrying a fresh event id. Bounded, because an
   * unbounded array in a jsonb column is the growth problem this file already
   * avoided for the per-open log.)
   */
  const seenKey = `${ev.kind}@${ev.at}`;
  const seen = Array.isArray(t.seen) ? (t.seen as string[]) : [];
  if (seen.includes(seenKey)) return base;
  const nextSeen = [...seen, seenKey].slice(-50);
  const prev = typeof t[countKey] === "number" ? (t[countKey] as number) : 0;
  /*
   * EARLIEST and LATEST by timestamp, not by delivery order.
   *
   * `?? ev.at` kept whichever event ARRIVED first, and `last_event_at = ev.at`
   * moved backwards on a late delivery. Webhooks retry and reorder, so "first
   * opened" was really "first delivered" — and it biased the one number a
   * broker times a follow-up off, in the direction that makes a counterparty
   * look more attentive than they were.
   */
  const earlier = (a: unknown, b: string): string => {
    const prevAt = typeof a === "string" ? a : null;
    if (!prevAt) return b;
    return Date.parse(b) < Date.parse(prevAt) ? b : prevAt;
  };
  const later = (a: unknown, b: string): string => {
    const prevAt = typeof a === "string" ? a : null;
    if (!prevAt) return b;
    return Date.parse(b) > Date.parse(prevAt) ? b : prevAt;
  };
  return {
    ...base,
    tracking: {
      ...t,
      seen: nextSeen,
      [countKey]: prev + 1,
      [firstKey]: earlier(t[firstKey], ev.at),
      last_event_at: later(t.last_event_at, ev.at),
      ...(ev.kind === "clicked" && ev.url ? { last_url: ev.url } : {}),
    },
  };
}

/**
 * What the account-status feed is allowed to do to a row it already found.
 *
 * Extracted from `app/api/webhooks/unipile/account/route.ts` (bug bounty, round
 * 6) because it was unreachable by any test. The two assertions that guarded it
 * read the route's SOURCE and pinned the strings `if (account.status ===
 * "revoked") {` and the absence of `account.status === "revoked" && ev.status`.
 * Deleting only the `return NextResponse.json(ACK);` INSIDE that block leaves
 * both strings byte-identical and restores the exact defect the block's
 * twenty-line comment describes: our own Disconnect triggers Unipile's
 * `DELETED`, which is remapped to `needs_reconnect`, falls through to the
 * update, and un-revokes a mailbox the desk deliberately removed. Green.
 *
 * A pure decision cannot be evaded that way — the caller either uses the answer
 * or does not compile.
 *
 * `revoked` is terminal to THIS feed for any incoming status, not just
 * `active`. The guard once read `&& ev.status === "active"`, which was correct
 * only while a vendor could say `revoked`; once DELETED/REMOVED/DISCONNECTED
 * were remapped to `needs_reconnect` that remap became the way through it.
 * Only a human leaves `revoked`, and only through /connect where a nonce
 * authorises it.
 */
export type AccountStatusDecision =
  | { action: "update"; to: AccountStatus }
  | { action: "ack"; reason: "unknown_status" | "no_change" | "frozen_revoked" };

export function decideAccountStatusWrite(
  account: { status: string },
  ev: { status: AccountStatus | null },
): AccountStatusDecision {
  // An unrecognised status changes NOTHING. Guessing would make this a remote
  // kill switch: one unexpected string and a working desk stops ingesting.
  if (!ev.status) return { action: "ack", reason: "unknown_status" };
  if (ev.status === account.status) return { action: "ack", reason: "no_change" };
  if (account.status === "revoked") return { action: "ack", reason: "frozen_revoked" };
  return { action: "update", to: ev.status };
}
