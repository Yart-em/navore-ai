/**
 * Channel-agnostic normalization of Unipile webhook events.
 *
 * v0 NOTE: Unipile payload shapes differ per channel (email / whatsapp /
 * telegram) and evolve. This normalizer is deliberately defensive: it
 * extracts what it can, and the VERBATIM event is always stored to R2
 * first — a wrong mapping here can never lose data, only mislabel it.
 * Harden against real payloads when the first live events arrive (check
 * raw objects in R2, then tighten this mapping).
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

export function normalizeUnipileEvent(event: Record<string, unknown>): NormalizedEvent {
  const msg = (event.message ?? event.data ?? event) as Record<string, unknown>;

  const providerEventId = String(
    msg.id ?? msg.message_id ?? event.id ?? event.event_id ?? crypto.randomUUID(),
  );
  const providerAccountId = String(
    event.account_id ?? event.accountId ?? msg.account_id ?? "unknown",
  );

  // Unipile timestamps arrive as epoch (s or ms) or ISO strings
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
    receivedAt,
    raw: event,
  };
}
