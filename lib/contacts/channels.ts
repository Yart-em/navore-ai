/**
 * X24.1 — channel quality. A flat array of strings cannot distinguish a
 * deliverable address from a dead one, or a mobile from a switchboard — and
 * the live merge proved it matters: 5 of 25 harvested emails came back
 * undeliverable while in every case the person's mobile survived. The stored
 * shape is now typed per channel entry; the legacy `{email: string[]}` shape
 * still parses (normalize first, never break on old rows).
 *
 * X48 species 4 — the shape split blinded dedup: the same person existed as
 * one row holding bare-string emails (crm_import shape) and one holding
 * `{v, source}` objects, and email-equality across the shapes never fired.
 * There is now ONE canonical entry shape — `{v, source, status?, ...}` —
 * minted only by `canonicalChannelEntry`, and ONE union writer,
 * `unionChannelEntries`, that every channel-appending lane goes through.
 * Reads stay both-shape tolerant (old rows may exist until migration 0115
 * folds them); writes are canonical-only from here on.
 *
 * WhatsApp REQUIRES a mobile number, and vendor "mobile" columns are
 * frequently wrong (five landlines arrived labelled mobile: +90 212/216,
 * +380 44, +30 210) — so type is re-derived from national mobile prefixes,
 * never trusted from the source column.
 */

export type ChannelStatus = "deliverable" | "undeliverable" | "unknown" | "shared_desk" | "legacy";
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

/* ── X48 species 4: the ONE canonical write path ── */

/**
 * The dedup key for a channel value: lowercase-trimmed email, digit-string
 * phone (E.164's "+" is presentation, the digits are the identity — the NEW-7
 * lesson: a "+90 532 …" vs "90532…" format difference never double-writes a
 * channel). This is the key every lane's matcher already converges on.
 */
export function channelEntryKey(kind: "email" | "wa" | "tg", value: string): string {
  const t = value.trim();
  return kind === "email" ? t.toLowerCase() : t.replace(/[^\d]/g, "");
}

/**
 * Mint the ONE canonical channel entry: `{v, source, ...}` — v trimmed,
 * provenance mandatory, quality/status/labels as extras. Every lane that
 * appends a channel builds its entries here, so the two historical shapes
 * (bare string vs object) can never diverge again.
 */
export function canonicalChannelEntry(
  value: string,
  source: string,
  extra?: Record<string, unknown>,
): ChannelEntry {
  return { v: value.trim(), source, ...(extra ?? {}) };
}

export interface ChannelUnion {
  /** The merged channel_ids object: untouched keys pass through verbatim;
   *  touched arrays come back canonical (legacy strings upgrade to entries —
   *  the markUndeliverable doctrine: old rows upgrade on write, never break). */
  ids: ChannelIds;
  /** How many incoming entries were genuinely new (appended). */
  added: number;
}

/**
 * Union incoming entries into a channel_ids object, deduped on
 * channelEntryKey. Default collision rule is SKIP: an incoming entry whose
 * key is already held never mutates the stored one (X24.1: a dead address
 * must never resurrect to "unknown" because a fresh import arrived).
 *
 * `onCollision: "fill"` is the DEDUP-PASS rule, for merging two rows of the
 * same person: the stored entry's MISSING fields fill from the incoming one,
 * with two safety overrides — `undeliverable` always wins (a bounce is a
 * hard stop, X25.5) and an unpickable reply verdict (X37's wrong_channel /
 * wrong_contact) is never lost to a bare duplicate.
 */
export function unionChannelEntries(
  raw: ChannelIds | null | undefined,
  incoming: Partial<Record<"email" | "wa" | "tg", (ChannelEntry | string)[]>>,
  opts: { onCollision?: "skip" | "fill" } = {},
): ChannelUnion {
  const out: ChannelIds = { ...(raw ?? {}) };
  let added = 0;
  for (const kind of ["email", "wa", "tg"] as const) {
    const list = incoming[kind];
    if (!list) continue; // an untouched kind passes through verbatim
    // the existing array comes back canonical: objects untouched (their
    // status/type/verified_at are evidence), bare strings upgrade with
    // honest provenance — never an invented one (parity with migration 0115)
    const rawList = Array.isArray(raw?.[kind]) ? raw[kind]! : [];
    const entries: ChannelEntry[] = [];
    for (const e of rawList) {
      if (typeof e === "string") { if (e.trim()) entries.push(canonicalChannelEntry(e, "unknown_legacy")); continue; }
      if (e && typeof e === "object" && typeof e.v === "string" && e.v.trim()) entries.push(e);
    }
    const byKey = new Map(entries.map((e, i) => [channelEntryKey(kind, e.v), i]));
    for (const inc of list) {
      // strip v/source from the extras so they cannot clobber the canonical head
      const { v: rawV, source: rawSource, ...rest } = typeof inc === "string" ? { v: inc, source: undefined } : inc;
      const entry = canonicalChannelEntry(rawV ?? "", rawSource ?? "unknown_legacy", rest);
      if (!entry.v) continue;
      const key = channelEntryKey(kind, entry.v);
      const at = byKey.get(key);
      if (at === undefined) {
        byKey.set(key, entries.length);
        entries.push(entry);
        added++;
      } else if (opts.onCollision === "fill") {
        const kept = entries[at];
        const filled = { ...kept } as Record<string, unknown>;
        for (const [k, v] of Object.entries(entry)) {
          if (k === "v") continue;
          if (filled[k] == null && v != null && v !== "") {
            filled[k] = v;
          }
        }
        if (kept.status === "undeliverable" || entry.status === "undeliverable") filled.status = "undeliverable";
        const unpickable = (s: unknown) => s === "wrong_channel" || s === "wrong_contact";
        if (unpickable(entry.reply_status) && !unpickable(kept.reply_status)) filled.reply_status = entry.reply_status;
        entries[at] = filled as unknown as ChannelEntry;
      }
    }
    out[kind] = entries;
  }
  return { ids: out, added };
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
 *    address stops the send worker re-picking it). X48: a `legacy` address
 *    (a dead/legacy domain folded by an entity merge) is equally unpickable.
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
    // X48: a `legacy`-marked address (a dead/legacy domain after an entity
    // merge) is as unpickable as a bounced one — outreach never mails a dead
    // lane, but the entry STAYS for identity matching
    const good = emails.find((e) => e.status !== "undeliverable" && e.status !== "legacy" && !UNPICKABLE_REPLY_STATUSES.has(e.reply_status ?? ""));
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
