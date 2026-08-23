import { createHash } from "crypto";

/**
 * Channel-agnostic normalization of Unipile webhook events.
 *
 * v0 NOTE: Unipile payload shapes differ per channel (email / whatsapp /
 * telegram) and evolve. This normalizer is deliberately defensive: it
 * extracts what it can, and the VERBATIM event is always stored to R2
 * first — a wrong mapping here can never lose data, only mislabel it.
 * Harden against real payloads when the first live events arrive.
 */

export type Channel = "email" | "whatsapp" | "telegram";
export type Direction = "inbound" | "outbound";

export interface NormalizedEvent {
  provider: "unipile";
  providerEventId: string;
  providerAccountId: string;
  channel: Channel;
  direction: Direction;
  threadRef: string | null;
  sender: string | null;           // from-address / handle, for own-origin detection
  receivedAt: string; // ISO
  raw: unknown;
}

function detectChannel(event: Record<string, unknown>): Channel {
  const t = String(event.type ?? event.event ?? "").toLowerCase();
  if (t.includes("whatsapp")) return "whatsapp";
  if (t.includes("telegram")) return "telegram";
  if (t.includes("mail")) return "email";
  // The flat messaging webhook carries account_type, not channel (X30.4.5c).
  const c = String(event.channel ?? event.account_type ?? "").toLowerCase();
  if (c.includes("whatsapp")) return "whatsapp";
  if (c.includes("telegram")) return "telegram";
  return "email";
}

/** Stable stringify (sorted keys) so the fallback ID survives retries. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

/**
 * X30.4.5 — WhatsApp's @lid ("hidden identifier") form, e.g.
 * `182682289991833@lid`. It is NOT the phone number: keying contacts on its
 * digits splits one counterparty into two book entries, and it must never be
 * treated as an email domain (`"@lid"` is not a domain — the suppression gate
 * checks).
 */
export function isLidIdentifier(s: string): boolean {
  return /@lid$/i.test(s.trim());
}

/**
 * Resolve an @lid sender to the counterparty's phone via Unipile attendee
 * records (docs + production-verified 2026-08-05: the attendee pull carries
 * `specifics.lid` and `specifics.phone_number`). Match is by exact id first,
 * then by digit form — the vendor is not consistent about the `@lid` suffix.
 * Pure: the caller supplies the attendee array (event payload, or the
 * chat-attendees API fetch in the sender backfill).
 */
export function resolveLidToPhone(lid: string, attendees: unknown): string | null {
  if (!Array.isArray(attendees)) return null;
  const lidDigits = lid.replace(/[^\d]/g, "");
  for (const a of attendees) {
    if (!a || typeof a !== "object") continue;
    const rec = a as Record<string, unknown>;
    const spec = (rec.specifics ?? {}) as Record<string, unknown>;
    const phone =
      ([spec.phone_number, spec.phone, rec.phone_number, rec.phone]
        .find((v): v is string => typeof v === "string" && v.length > 0)) ?? null;
    if (!phone) continue;
    const keys = [spec.lid, rec.provider_id, rec.id, rec.attendee_id]
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    if (keys.some((k) => k === lid || (lidDigits.length > 0 && k.replace(/[^\d]/g, "") === lidDigits))) {
      return phone;
    }
  }
  return null;
}

/**
 * The message container of a Unipile event — the one object the normalizer
 * reads sender/thread/date from. Exported for the X52.4 thread-ref repair:
 * the repair reads RFC822 headers off the SAME container the ingest rule
 * reads provider thread ids from, so the two can never disagree about which
 * object in a raw is the message.
 *
 * X30.4.5c — the LIVE messaging webhook is FLAT (copilot repro 2026-08-05,
 * 84/84 live rows sender-null): `message` is the TEXT STRING (or an id-less
 * object), while the sender (an OBJECT), message_id, chat_id, is_sender and
 * timestamp all ride the top level. The old `message ?? data ?? event` read
 * made msg a STRING and every field read undefined. When message is not an
 * id-bearing object, the EVENT is the message container.
 *
 * X42.28(b): the live EMAIL webhook wraps the mail object one key down —
 * production rows arrived sender/thread NULL in both (all 228 live-window
 * rows; the documented flat shape reads fine, the wrapped one nulls exactly
 * those two fields). When the container has NO sender and NO thread signal,
 * descend one level through the known wrapper keys — a wrapped mail yields
 * its from_attendee/thread, never a null row.
 */
export function unipileMessageContainer(event: Record<string, unknown>): Record<string, unknown> {
  const rawMsg = event.message ?? event.data;
  let msg = (
    rawMsg && typeof rawMsg === "object" &&
      ((rawMsg as Record<string, unknown>).id != null || event.message_id == null)
      ? rawMsg
      : event
  ) as Record<string, unknown>;

  const hasContent = (c: Record<string, unknown>) =>
    c.from_attendee != null || c.from != null || c.sender_id != null || c.sender != null ||
    c.chat_id != null || c.thread_id != null || c.conversation_id != null;
  if (msg === event && !hasContent(msg)) {
    const pick = (v: unknown): Record<string, unknown> | null =>
      v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    const WRAPPERS = ["message", "data", "email", "mail", "payload", "object", "body"];
    let found: Record<string, unknown> | null = null;
    for (const k of WRAPPERS) {
      const c = pick(event[k]);
      if (c && (c.id != null || c.message_id != null) && hasContent(c)) { found = c; break; }
      if (c) {
        for (const k2 of WRAPPERS) {
          const inner = pick(c[k2]);
          if (inner && (inner.id != null || inner.message_id != null) && hasContent(inner)) { found = inner; break; }
        }
      }
      if (found) break;
    }
    if (found) msg = found;
  }
  return msg;
}

export function normalizeUnipileEvent(event: Record<string, unknown>): NormalizedEvent {
  const msg = unipileMessageContainer(event);

  const explicitId = msg.id ?? msg.message_id ?? event.id ?? event.event_id;
  // Fix (review #12): NEVER randomUUID here — a payload without an id would
  // become a "new" event on every retry. Content-hash fallback is stable.
  const providerEventId = explicitId
    ? String(explicitId)
    : `sha256:${createHash("sha256").update(stableStringify(event)).digest("hex")}`;

  const providerAccountId = String(
    event.account_id ?? event.accountId ?? msg.account_id ?? "unknown",
  );

  const rawTs = msg.timestamp ?? msg.date ?? event.timestamp ?? event.created_at;
  let receivedAt = new Date().toISOString();
  if (typeof rawTs === "number") {
    receivedAt = new Date(rawTs > 1e12 ? rawTs : rawTs * 1000).toISOString();
  } else if (typeof rawTs === "string" && rawTs.length > 0) {
    const parsed = new Date(rawTs);
    if (!Number.isNaN(parsed.getTime())) receivedAt = parsed.toISOString();
  }

  // X30.4.5: the docs say boolean, but production WhatsApp items carry
  // NUMERIC is_sender (0|1) — `=== true` mislabels every own-phone send as
  // inbound (the echo-chamber guard then reads it as a counterparty).
  const direction: Direction =
    msg.is_sender === true || msg.is_sender === 1 ||
    msg.from_me === true || msg.from_me === 1 ||
    msg.direction === "outbound"
      ? "outbound"
      : "inbound";

  // Unipile mail objects carry the address on from_attendee.identifier
  // (display_name holds the human name); chat objects carry the provider's
  // sender id on sender_id (docs: "a phone number, an email, a username or an
  // ID" — for WhatsApp often an @lid value). Read all three — the sender
  // address is the join key for contact/broker attribution. Empty strings
  // fall THROUGH (an empty `from` must never shadow a real attendee id —
  // a stamped "" passes no guard and blocks re-stamping forever).
  const firstStr = (...vs: unknown[]) =>
    vs.find((v): v is string => typeof v === "string" && v.length > 0);
  const fromAttendee = (msg.from_attendee ?? msg.from) as Record<string, unknown> | string | undefined;
  const attendeeAddr =
    fromAttendee && typeof fromAttendee === "object"
      ? firstStr(fromAttendee.identifier, fromAttendee.address, fromAttendee.email)
      : undefined;
  const chatSenderId = firstStr(msg.sender_id, msg.sender_attendee_id);
  // Messaging webhook payloads can carry `sender` as an OBJECT — the old
  // `(msg.sender as string)` cast would have stamped "[object Object]". The
  // flat live webhook's shape is {attendee_id, attendee_provider_id,
  // attendee_name} (copilot repro): the PROVIDER id is the channel key.
  const senderObj =
    msg.sender && typeof msg.sender === "object"
      ? firstStr(
          (msg.sender as Record<string, unknown>).identifier,
          (msg.sender as Record<string, unknown>).attendee_provider_id,
          (msg.sender as Record<string, unknown>).provider_id,
          (msg.sender as Record<string, unknown>).address,
          (msg.sender as Record<string, unknown>).id,
          (msg.sender as Record<string, unknown>).attendee_id,
        )
      : undefined;
  let sender =
    (typeof msg.from === "string" && msg.from ? msg.from : undefined) ??
    attendeeAddr ??
    chatSenderId ??
    (typeof msg.sender === "string" && msg.sender ? msg.sender : undefined) ??
    senderObj ??
    null;

  // X30.4.5: an @lid is WhatsApp's hidden identifier, NOT the phone — keying
  // the book on its digits splits every counterparty in two. Resolve it to
  // the phone via attendee records when the payload carries them (the live
  // messaging webhook does: event-level `attendees`; history items don't —
  // the sender backfill resolves those via the chat-attendees API).
  if (sender && isLidIdentifier(sender)) {
    const phone = resolveLidToPhone(sender, event.attendees ?? msg.attendees);
    if (phone) sender = phone;
  }

  const threadRef =
    (msg.chat_id as string) ??
    (msg.thread_id as string) ??
    (msg.conversation_id as string) ??
    null;

  return {
    provider: "unipile",
    providerEventId,
    providerAccountId,
    channel: detectChannel(event),
    direction,
    threadRef,
    sender,
    receivedAt,
    raw: event,
  };
}
