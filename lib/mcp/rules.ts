/**
 * X42.17(c) — the desk rules the MCP tools enforce IN code, pure and tested.
 *
 *   - the own-identities blocklist: the desk's own numbers and house
 *     addresses are NEVER recipients (and never extraction subjects) —
 *     hard-refused, not warned;
 *   - the review buffer: a queued message defaults to a review window before
 *     the send worker may see it (desk cadence, named);
 *   - the no-reintroduction rule: a recipient with thread history must not
 *     get a cold-intro message — the check is by channel, and a prior thread
 *     blocks unless the caller names why (`force_reason`);
 *   - WA-primary (X42.12b): a contact holding a WhatsApp number gets the
 *     shadow suggestion on every email.
 */

/** The desk's own identities — digit-normalized phones + lowercase emails.
 *  Hard-refused as recipients and as extraction subjects (X42.17c). */
export const OWN_IDENTITY_PHONES = new Set([
  "41765935703", // Artem's +41 76 593 5703
]);
export const OWN_IDENTITY_EMAILS = new Set([
  "chartering@thenavore.com",
  "artem@thenavore.com",
  "artem@bunn.world",
]);

export function isOwnIdentity(channel: string): boolean {
  const s = channel.trim().toLowerCase();
  if (OWN_IDENTITY_EMAILS.has(s)) return true;
  const digits = s.replace(/[^\d]/g, "");
  return digits.length >= 7 && OWN_IDENTITY_PHONES.has(digits);
}

/** The default review buffer before a queued message may send (minutes). */
export const REVIEW_BUFFER_MINUTES = 30;

/** WA-primary: should this email carry a WA shadow nudge? (the contact holds
 *  a number = the desk's primary lane is available) */
export function waShadowSuggested(channelIds: { wa?: unknown[] } | null | undefined): boolean {
  return (channelIds?.wa?.length ?? 0) > 0;
}

/** The no-reintroduction rule's verdict for one recipient channel. */
export type ReintroductionCheck =
  | { ok: true }
  | { ok: false; reason: string };

export function checkReintroduction(priorThreadCount: number, forceReason: string | null | undefined): ReintroductionCheck {
  if (priorThreadCount <= 0) return { ok: true };
  if (forceReason && forceReason.trim().length >= 8) return { ok: true };
  return {
    ok: false,
    reason: `${priorThreadCount} prior message(s) on this thread — a cold intro to someone we already talk to is the desk's cardinal sin. Pass force_reason (why this is not a re-introduction) or open the existing thread instead.`,
  };
}
