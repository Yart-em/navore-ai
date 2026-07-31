/**
 * X24.1 — channel quality. A flat array of strings cannot distinguish a
 * deliverable address from a dead one, or a mobile from a switchboard — and
 * the live merge proved it matters: 5 of 25 harvested emails came back
 * undeliverable while in every case the person's mobile survived. The stored
 * shape is now typed per channel entry; the legacy `{email: string[]}` shape
 * still parses (normalize first, never break on old rows).
 *
 * WhatsApp REQUIRES a mobile number, and vendor "mobile" columns are
 * frequently wrong (five landlines arrived labelled mobile: +90 212/216,
 * +380 44, +30 210) — so type is re-derived from national mobile prefixes,
 * never trusted from the source column.
 */

export type ChannelStatus = "deliverable" | "undeliverable" | "unknown";
export type ChannelType = "mobile" | "landline" | "unknown";

export interface ChannelEntry {
  v: string;
  status?: ChannelStatus;
  type?: ChannelType;
  verified_at?: string;
  source?: string;
  /** X37: a reply-derived verdict on THIS channel. wrong_channel and
   *  wrong_contact are unpickable by the send path (bounty #4: the tombstone
   *  stopped ingest, not the send — the very address the counterparty called
   *  wrong/private went out again on the next wave). */
  reply_status?: string;
}

export type ChannelIds = Partial<Record<"email" | "wa" | "tg", (string | ChannelEntry)[]>>;

/** Legacy strings become typed entries (status/type unknown — never invented). */
export function normalizeChannelIds(raw: ChannelIds | null | undefined): Partial<Record<"email" | "wa" | "tg", ChannelEntry[]>> {
  const out: Partial<Record<"email" | "wa" | "tg", ChannelEntry[]>> = {};
  for (const k of ["email", "wa", "tg"] as const) {
    const list = raw?.[k];
    if (!Array.isArray(list)) continue;
    out[k] = list
      .map((e): ChannelEntry | null => {
        if (typeof e === "string") return e.trim() ? { v: e } : null;
        if (e && typeof e === "object" && typeof e.v === "string" && e.v.trim()) return e;
        return null;
      })
      .filter((e): e is ChannelEntry => e != null);
  }
  return out;
}

/**
 * National mobile prefixes for the beachhead (and the big disambiguators —
 * the live wrong-mobile set was Istanbul/Kyiv/Athens landlines labelled
 * mobile). Returns "mobile" ONLY on a known mobile pattern, "landline" on a
 * known landline pattern, "unknown" otherwise — an unproven number is never
 * confidently typed in either direction.
 */
export function phoneType(phone: string): ChannelType {
  let d = phone.replace(/[^\d+]/g, "").replace(/^00/, "+");
  // TR local format: 0 + 5xx + 9 digits is a mobile with its trunk prefix
  if (/^05\d{9}$/.test(d)) d = "+90" + d.slice(1);
  if (!d.startsWith("+") && /^[67]\d{8}$/.test(d)) d = "+380" + d; // UA local mobile
  if (/^0[67]\d{8}$/.test(d)) d = "+380" + d.slice(1); // UA trunk-0 form
  if (/^\+90(212|216)\d+/.test(d)) return "landline"; // Istanbul (the live wrong set)
  if (/^\+90(2|3|4)\d+/.test(d)) return "landline"; // other TR fixed lines
  if (/^\+905\d{9}$/.test(d)) return "mobile"; // TR mobiles are 5xx + 9 digits
  if (/^\+38044\d+/.test(d)) return "landline"; // Kyiv (the live wrong set)
  if (/^\+380(5|6|7|9)\d{8}$/.test(d)) return "mobile"; // UA mobile ranges
  if (/^\+380(3|4|8)\d+/.test(d)) return "landline";
  if (/^\+30210\d+/.test(d)) return "landline"; // Athens (the live wrong set)
  if (/^\+3069\d{8}$/.test(d)) return "mobile"; // GR mobile
  if (/^\+302(1|2|3|4|5|6|7|8)\d+/.test(d)) return "landline";
  if (/^\+407\d{8}$/.test(d)) return "mobile"; // RO mobile
  if (/^\+40(2|3)\d+/.test(d)) return "landline";
  if (/^\+359(8[789]|9[89])\d{7}$/.test(d)) return "mobile"; // BG mobile
  if (/^\+373(6|7)\d{7}$/.test(d)) return "mobile"; // MD mobile
  if (/^\+79\d{9}$/.test(d)) return "mobile"; // RU mobile
  if (/^\+447\d{9}$/.test(d)) return "mobile"; // UK mobile
  return "unknown";
}

export interface SendChannel {
  kind: "email" | "wa";
  value: string;
  why: string;
}

/**
 * The send worker's pick, with the X24.1/X25.5/X37 rules:
 *  - email kind: deliverable/unknown status over undeliverable; when EVERY
 *    address is undeliverable there is NO pick (X25 acceptance #6 — a bounced
 *    address stops the send worker re-picking it).
 *  - an entry whose reply verdict marked it wrong (X37: wrong_channel —
 *    "this is my private number"; wrong_contact — "not them") is as
 *    unpickable as a dead one: the tombstone stops INGEST; this stops SENDING
 *    (bounty #4 — they are the same failure from two directions).
 *  - wa kind: MOBILE ONLY (WhatsApp requires it); a landline or untyped
 *    number is never picked silently — the caller gets the named reason.
 */
const UNPICKABLE_REPLY_STATUSES = new Set(["wrong_channel", "wrong_contact"]);

export function selectSendChannel(
  raw: ChannelIds | null | undefined,
  kind: "email" | "wa",
): SendChannel | null {
  const ch = normalizeChannelIds(raw);
  if (kind === "email") {
    const emails = ch.email ?? [];
    const good = emails.find((e) => e.status !== "undeliverable" && !UNPICKABLE_REPLY_STATUSES.has(e.reply_status ?? ""));
    if (good) return { kind, value: good.v, why: `email ${good.status ?? "unknown"}` };
    return null; // all dead or none — a bounce is a hard stop, not a last resort
  }
  const was = ch.wa ?? [];
  const mobile = was.find((e) => !UNPICKABLE_REPLY_STATUSES.has(e.reply_status ?? "") && ((e.type ?? "unknown") === "mobile" || phoneType(e.v) === "mobile"));
  if (mobile) return { kind, value: mobile.v, why: "mobile (re-classified by prefix, not the source column)" };
  return null; // WhatsApp requires mobile — a landline is not a fallback
}

/**
 * X25.5 — the bounce loop closes here. A `bounced`/`failed` receipt writes
 * `status: "undeliverable"` back onto that address in `contacts.channel_ids`
 * — the mechanism that stops the send worker re-picking the dead addresses.
 * Legacy string entries normalize to typed ones on write-back (the X24.1
 * direction; old rows upgrade, never break). Returns null when the address is
 * not present — the caller distinguishes "no such address" from "already
 * marked".
 */
export function markUndeliverable(
  raw: ChannelIds | null | undefined,
  address: string,
  source: string,
): ChannelIds | null {
  const ch = normalizeChannelIds(raw);
  const emails = ch.email ?? [];
  const needle = address.trim().toLowerCase();
  let changed = false;
  const next = emails.map((e) => {
    if (e.v.trim().toLowerCase() !== needle) return e;
    changed = true;
    return { ...e, status: "undeliverable" as const, verified_at: new Date().toISOString(), source };
  });
  if (!changed) return null;
  return { ...(raw ?? {}), email: next };
}

/** X24.6's kept-row predicate: outreach-relevant AND (a mobile OR an email
 *  not marked undeliverable). Crew rows, contact-less rows, dead-email-with-
 *  landline rows — dropped with the reason named. */
export function passesImportGate(c: { name?: string; role?: string; email?: string; phone?: string; email_status?: "deliverable" | "undeliverable" | "unknown" }): { keep: boolean; reason: string | null } {
  const role = (c.role ?? "").toLowerCase();
  if (/crew|captain|master|chief officer|chief engineer|bosun|seaman|sailor|crew/.test(role)) {
    return { keep: false, reason: "crew — not an outreach target (the live gate: 155 of 203 dropped here)" };
  }
  const phone = (c.phone ?? "").trim();
  const email = (c.email ?? "").trim();
  if (!phone && !email) return { keep: false, reason: "no channel at all" };
  if (phone && phoneType(phone) === "mobile") return { keep: true, reason: null };
  if (email && c.email_status !== "undeliverable") return { keep: true, reason: null };
  return {
    keep: false,
    reason: email && c.email_status === "undeliverable"
      ? `only email is marked undeliverable and phone is ${phoneType(phone)} (WhatsApp requires mobile)`
      : `phone is ${phoneType(phone)} (WhatsApp requires mobile) and there is no usable email`,
  };
}
