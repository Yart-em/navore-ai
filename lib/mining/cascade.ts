/**
 * X27/X28 — the inbox-mining cascade. Everything here is PURE and
 * deterministic: the cheap stages that remove only what is CERTAINLY not
 * business, plus the ranking rules that decide what the model ever sees.
 * Recall beats precision at every stage (X28): a dropped broker is
 * invisible, a kept newsletter costs one classification.
 *
 * The live-desk anchors (Amendment A3, the MAP Chartering desk): hotmail.com
 * was the single largest maritime sender; the most-recent-N probe dropped
 * 486 emails of which 480 were never opened — the desk's richest address;
 * the corpus's "largest tonnage source" by regex was one negotiation in
 * fragments. Those three facts shape every rule below.
 */

/** Freight vocabulary for RANKING (X27.2) — never for killing. A message is
 *  ranked by how much of this it carries; classification is the model's job.
 *  Bounty #10: everyday-English tokens ("open", "subject", "offers", "ideas",
 *  "rate", "med", "bs") made the blacklist-candidate gate unreachable (one
 *  stray hit kept a social chat forever with no model call) — pruned. */
export const FREIGHT_VOCAB: readonly string[] = [
  "dwt", "dwcc", "laycan", "ballast", "fixture", "recap", "charter", "voyage",
  "tonnage", "cargo", "freight", "demurrage", "despatch", "laytime", "sof",
  "nor", "aps", "aip", "ppt", "stem", "grain", "wheat", "corn", "barley",
  "bps", "blk", "bulk", "coaster", "supramax", "handymax", "panamax", "imo",
  "blt", "grt", "nrt", "loa", "holds", "hatches", "gear", "crane",
  "load", "disch", "discharge", "loading", "hire", "tc",
  "comm", "subs", "indication",
  "reni", "izmail", "constanta", "odesa", "chornomorsk", "danube", "sulina",
  "marmara", "djibouti",
];

/** Multi-word freight phrases — checked against the raw text (bounty #11:
 *  WORD_RE is single-word, so the highest-value Black Sea phrases never
 *  fired). */
export const FREIGHT_PHRASES: readonly string[] = [
  "ice class", "address comm", "black sea", "red sea", "clean fix", "open port",
];

const WORD_RE = /[a-z]+/g;

/** Vocabulary hits per message — the RANKING signal (never a kill switch). */
export function freightScore(text: string): number {
  const lower = text.toLowerCase();
  const words = lower.match(WORD_RE) ?? [];
  let hits = 0;
  const seen = new Set<string>();
  for (const w of words) {
    if (!seen.has(w) && (FREIGHT_VOCAB as readonly string[]).includes(w)) {
      seen.add(w);
      hits += 2; // distinct terms weigh more than repetitions
    } else if ((FREIGHT_VOCAB as readonly string[]).includes(w)) {
      hits += 1;
    }
  }
  for (const p of FREIGHT_PHRASES) {
    if (lower.includes(p)) hits += 2;
  }
  return hits;
}

/* ─── X27.1 — the two-day rule ─── */

export interface ChatMessage {
  at: string; // ISO
  text: string;
  outbound?: boolean;
}

export interface ChatWindow {
  start: string;
  end: string;
  messages: ChatMessage[];
  score: number;
}

export const WINDOW_MS = 2 * 86_400_000;

/** Group a chat's messages into consecutive two-day windows OF MESSAGING
 *  (not calendar windows): a window opens at the first message after a ≥2-day
 *  silence. Brokers type in fragments; a single line carries no signal —
 *  the window, not the message, is the screening unit (X27.1). */
export function twoDayWindows(messages: ChatMessage[]): ChatWindow[] {
  const sorted = messages.slice().sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const windows: ChatWindow[] = [];
  let cur: ChatMessage[] = [];
  let curStart = 0;
  for (const m of sorted) {
    const t = Date.parse(m.at);
    if (cur.length && t - curStart >= WINDOW_MS) {
      windows.push(makeWindow(cur));
      cur = [];
    }
    if (!cur.length) curStart = t;
    cur.push(m);
  }
  if (cur.length) windows.push(makeWindow(cur));
  return windows;
}

function makeWindow(messages: ChatMessage[]): ChatWindow {
  return {
    start: messages[0].at,
    end: messages[messages.length - 1].at,
    messages,
    score: messages.reduce((s, m) => s + freightScore(m.text), 0),
  };
}

/** X27.1: a chat with NOTHING freight-related across its windows is the
 *  blacklist CANDIDATE (the model confirms — X27.3 adds only the obviously
 *  unrelated; a false blacklist is unrecoverable). Anything else is resolved. */
export function isBlacklistCandidate(windows: ChatWindow[]): boolean {
  return windows.length > 0 && windows.every((w) => w.score === 0);
}

/* ─── X27.2 — give-up must not be positional ─── */

/**
 * Spread a counterparty's history across the WHOLE date range, ranked by
 * freight vocabulary. The naive most-recent-N probe cost the corpus's
 * richest sender (486 emails, 480 never opened — all sat below the fold).
 * The sample is: top-ranked by score, but no more than `perWindow` from any
 * one window — so one hot week cannot crowd out the year.
 * `scoreBoost` (e.g. the folder prior, X28.2) rides the ranking — bounty
 * #12: it was accepted and never read, so "folders rank" was a claim, not a
 * mechanism.
 */
export function spreadSample<T extends { at: string; text: string; scoreBoost?: number }>(messages: T[], n: number, perWindow = 2): T[] {
  const scoreOf = (m: T) => freightScore(m.text) + (m.scoreBoost ?? 0);
  const windows = twoDayWindows(messages);
  const picked: T[] = [];
  const ranked = windows
    .map((w) => ({ w, msgs: (w.messages as T[]).slice().sort((a, b) => scoreOf(b) - scoreOf(a)) }))
    .sort((a, b) => b.w.score - a.w.score);
  for (const { msgs } of ranked) {
    for (const m of msgs.slice(0, perWindow)) {
      if (picked.length < n) picked.push(m);
    }
  }
  // backfill from the long tail when windows were thin — still spread, still
  // ranked, never "the most recent N"
  if (picked.length < n) {
    const rest = messages
      .filter((m) => !picked.includes(m))
      .sort((a, b) => scoreOf(b) - scoreOf(a));
    for (const m of rest) {
      if (picked.length < n) picked.push(m);
    }
  }
  return picked;
}

/* ─── X28 stage 1 — domain ─── */

/** Organisational kill-list: ad, retail, utility, bank, gov, telecom, travel,
 *  SaaS notification domains. FREE-MAIL is never on it (X28.1 — hotmail.com
 *  was the single largest maritime sender on the live desk): the filter
 *  applies to the ORGANISATION, never the mailbox provider. */
const DOMAIN_KILL = new Set([
  "amazon.com", "amazon.co.uk", "ebay.com", "aliexpress.com", "etsy.com",
  "facebook.com", "instagram.com", "twitter.com", "x.com", "tiktok.com",
  "linkedin.com", "indeed.com", "glassdoor.com", "monster.com",
  "google.com", "youtube.com", "accounts.google.com", "calendar.google.com",
  "microsoft.com", "teams.microsoft.com", "zoom.us", "slack.com", "notion.so",
  "dropbox.com", "docusign.com", "adobe.com", "canva.com", "figma.com",
  "booking.com", "airbnb.com", "expedia.com", "ryanair.com", "wizzair.com", "turkishairlines.com",
  "revolut.com", "paysera.com", "paypal.com", "wise.com", "stripe.com",
  "vodafone.com", "orange.com", "telekom.com", "turkcell.com", "cosmote.gr",
  "dhl.com", "fedex.com", "ups.com", "gls.com", "dpd.com", "sameday.ro",
  "gov.ro", "gov.ua", "gov.tr", "anaf.ro", "customs.gov.ua",
  "netflix.com", "spotify.com", "apple.com", "icloud.com",
]);

/** Free-mail providers: never dropped, never even ranked down (X28.1).
 *  Exported for the X29 website lane: a free-mail domain is never a company
 *  website. */
export const FREE_MAIL = new Set([
  "hotmail.com", "hotmail.co.uk", "outlook.com", "gmail.com", "yahoo.com",
  "yahoo.co.uk", "aol.com", "icloud.com", "mail.com", "gmx.com", "yandex.com",
  "ukr.net", "i.ua", "meta.ua", "mail.ru", "rambler.ru", "abv.bg", "windowslive.com",
]);

export type DomainVerdict = { kill: false; reason: null } | { kill: true; reason: string };

export function domainKill(senderAddress: string): DomainVerdict {
  const domain = senderAddress.split("@")[1]?.toLowerCase().trim();
  if (!domain) return { kill: false, reason: null };
  if (FREE_MAIL.has(domain)) return { kill: false, reason: null }; // X28.1, first, always
  const bare = domain.replace(/^www\./, "");
  if (DOMAIN_KILL.has(bare)) return { kill: true, reason: `domain kill-list (${bare})` };
  // subdomains of a killed organisation inherit (mail.google.com, notify.linkedin.com)
  const parts = bare.split(".");
  for (let i = 1; i < parts.length - 1; i++) {
    const parent = parts.slice(i).join(".");
    if (DOMAIN_KILL.has(parent)) return { kill: true, reason: `domain kill-list via parent (${parent})` };
  }
  return { kill: false, reason: null };
}

/* ─── X28 stage 2 — subject ─── */

/** Transactional-mail patterns: order confirmations, invoices, job alerts,
 *  parcel tracking, calendar machinery. Anchored patterns, reviewed against
 *  the live kill (6,609 → 1,464) — recall beats precision, so these are
 *  deliberately few and certain. */
const SUBJECT_KILL: readonly RegExp[] = [
  /\b(order|purchase)\s+(confirmation|confirmed|receipt|summary)\b/i,
  /\b(invoice|proforma|credit note|payment (reminder|receipt|failed|successful))\b/i,
  /\b(paysera|revolut|paypal|wise|stripe)\b/i,
  /\b(parcel|package|shipment|delivery)\D{0,4}(tracking|update|notification|exception)\b/i,
  /\b(track your (parcel|package|order))\b/i,
  /\b(job alert|new jobs? (for you|matching)|recommended jobs?|career)\b/i,
  /\b(verify your (email|account)|confirm your (email|account)|password reset|sign-?in code|one-?time (code|passcode)|otp)\b/i,
  /\b(new (comment|follower|connection|like)|mentioned you|tagged you)\b/i,
  /\b(out of office|automatic reply|auto-?reply|vacation)\b/i,
  /\b(newsletter|weekly digest|daily digest|unsubscribe)\b/i,
  /\b(boarding pass|e-?ticket|booking confirmation|hotel confirmation)\b/i,
  /\b(statement (is ready|available)|account statement|bank statement)\b/i,
];

export function subjectKill(subject: string): DomainVerdict {
  const s = subject.trim();
  if (!s) return { kill: false, reason: null };
  for (const re of SUBJECT_KILL) {
    const m = s.match(re);
    if (m) return { kill: true, reason: `subject pattern "${m[0].toLowerCase()}"` };
  }
  return { kill: false, reason: null };
}

/* ─── X28.2 — folder is a weak prior, never a kill ─── */

/** Folders RANK, they never exclude. A desk's chartering mail lived in named
 *  folders and its Inbox held 8 of 6,972 — a folder-based kill discarded a
 *  `friends` folder with 12 chartering-vocabulary emails. The prior is a
 *  small score nudge, nothing more. */
export function folderPrior(folder: string | null | undefined): number {
  const f = (folder ?? "").toLowerCase();
  if (!f) return 0;
  if (/(spam|junk|trash|bin|deleted|спам|корзина|απορρίμματα)/.test(f)) return -1; // a nudge, not a kill
  // X42.28(c): the desk's Outlook is Russian and its brokers Greek — the
  // freight vocabulary scores in those languages too («Суда»/«Фрахт» scored
  // 0 where "Vessels" scores +2)
  if (/(charter|freight|cargo|tonnage|fixture|ships?|vessels?|trade|суда|фрахт|груз|грузы|тоннаж|паром|плавание|πλοί|πλοία|φορτί|ναύλ|χύδην)/.test(f)) return 2;
  return 0;
}

/* ─── X28.3 / X28.4 — stage 4 inherits; attribute by sender ─── */

/** Stage 4 reads attachments ONLY for senders the body stage proved relevant,
 *  and only document types — filename keyword filtering is worthless (it
 *  returned car price lists and missed `mv valentina i - oris - clean fixture`). */
export function isReadableDocument(name: string, mime: string): boolean {
  const n = name.toLowerCase();
  if (/\.(pdf|csv|tsv|txt|doc|docx|xls|xlsx)$/.test(n)) return true;
  return /^(application\/(pdf|msword|vnd\.|csv)|text\/)/.test(mime);
}

/** X28.4: an invoice ADDRESSED TO a proven-good sender is not a chartering
 *  document — selection is by SENDER, never by participant (any-participant
 *  selection queued 200 Paysera PDFs). */
export function attributeBySender<T extends { sender: string }>(items: T[], goodSenders: Set<string>): T[] {
  return items.filter((i) => goodSenders.has(i.sender.toLowerCase()));
}

/** Normalize an address/handle for the suppression lookup (lowercase, trimmed). */
export function normalizeChannelId(raw: string): string {
  return raw.trim().toLowerCase();
}
