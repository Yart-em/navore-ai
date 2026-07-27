/**
 * Unipile's OTHER two webhooks: account status, and mail tracking.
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
 *   - **Mail tracking** answers "has the owner opened the proposal yet?", which
 *     is the difference between a considered follow-up and a blind one.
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

/* ───────────────────────────── mail tracking ───────────────────────────── */

export type TrackingKind = "opened" | "clicked";

export interface TrackingEvent {
  kind: TrackingKind;
  /** The id Unipile gave us when WE sent — how this joins to outreach_log. */
  providerMessageId: string;
  at: string;
  url: string | null;
}

/**
 * Tracking only ever describes mail Navore itself sent: an open is a pixel in a
 * body we composed. Mail the broker sends from their own client is invisible to
 * it, and so is every message we merely read. Worth stating because the obvious
 * expectation — "now I can see who opened my emails" — is broader than what
 * this can deliver.
 */
export function parseTracking(body: unknown): TrackingEvent | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const id = b.message_id ?? b.messageId ?? b.tracking_id ?? b.email_id;
  if (typeof id !== "string" || !id) return null;

  const rawKind = String(b.event ?? b.type ?? b.status ?? "").toLowerCase();
  const kind: TrackingKind | null = rawKind.includes("click")
    ? "clicked"
    : rawKind.includes("open") || rawKind.includes("read")
      ? "opened"
      : null;
  if (!kind) return null;

  const at = typeof b.timestamp === "string" ? b.timestamp : typeof b.date === "string" ? b.date : null;
  const parsed = at ? new Date(at) : null;
  return {
    kind,
    providerMessageId: id,
    at: parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString(),
    url: typeof b.url === "string" ? b.url : null,
  };
}

/**
 * Fold a tracking event into an outreach row's `meta`.
 *
 * Counts and firsts, never a per-open log: "opened 4 times, first at 09:12" is
 * what a broker acts on, and an array of timestamps in a jsonb column grows
 * without bound. FIRST open is kept rather than last, because the question is
 * "how long did they sit on it", and last-open answers a different one.
 */
export function applyTracking(
  meta: Record<string, unknown> | null,
  ev: TrackingEvent,
): Record<string, unknown> {
  const base = meta ?? {};
  const t = (base.tracking ?? {}) as Record<string, unknown>;
  const countKey = ev.kind === "opened" ? "opens" : "clicks";
  const firstKey = ev.kind === "opened" ? "first_opened_at" : "first_clicked_at";
  /*
   * Vendor retries resend the SAME event, and `prev + 1` counted each one. The
   * open count is what a broker times a follow-up on, so it must not be
   * inflatable by a redelivery — every 500 from this route (or any at-least-once
   * delivery) produced one.
   *
   * Keyed on kind+timestamp, which is what a retry repeats. Bounded, because an
   * unbounded array in a jsonb column is the growth problem this file already
   * avoided for the per-open log.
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
