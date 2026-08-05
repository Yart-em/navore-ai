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
  const c = String(event.channel ?? "").toLowerCase();
  if (c === "whatsapp" || c === "telegram") return c;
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

export function normalizeUnipileEvent(event: Record<string, unknown>): NormalizedEvent {
  const msg = (event.message ?? event.data ?? event) as Record<string, unknown>;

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

  const direction: Direction =
    msg.is_sender === true || msg.from_me === true || msg.direction === "outbound"
      ? "outbound"
      : "inbound";

  // Unipile mail objects carry the address on from_attendee.identifier
  // (display_name holds the human name); chat objects use .address. Read both —
  // the sender address is the join key for contact/broker attribution.
  const fromAttendee = (msg.from_attendee ?? msg.from) as Record<string, unknown> | string | undefined;
  const attendeeAddr =
    fromAttendee && typeof fromAttendee === "object"
      ? ((fromAttendee.identifier ?? fromAttendee.address ?? fromAttendee.email) as string | undefined)
      : undefined;
  const sender =
    (typeof msg.from === "string" ? msg.from : undefined) ??
    attendeeAddr ??
    (msg.sender as string) ??
    null;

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
