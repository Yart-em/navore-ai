/**
 * X26 — the /comms folder's derivation layer. Everything here is PURE: the
 * API route assembles raw rows, these functions derive what the desk reads —
 * the receipt strip, the follow-up queue, the wave/why-not-sent line. The
 * honesty rules (X25.5) are structural, not cosmetic:
 *
 *   - an open is a pixel fetch, not a human — the strip shows "opened ×N",
 *     never "interested";
 *   - untracked steps are GREYED, never absent — a hand-sent WhatsApp has no
 *     drafted/approved steps and email has no delivered step, and the folder
 *     must show that absence of receipts is not absence of interest;
 *   - receipts NEVER touch willingness, reliability, or any price — their one
 *     job is ordering this queue. The queue's ordering uses receipts and
 *     timestamps ONLY; there is deliberately no other input.
 */

export interface CommsOutreach {
  id: string;
  counterparty_id: string | null;
  contact_id: string | null;
  imo: number | null;
  status: string; // proposed | approved | sending | sent | blocked | rejected | expired
  wave: number | null;
  created_at: string | null;
  approved_at: string | null;
  sent_at: string | null;
  cooldown_until: string | null;
  meta: {
    to?: string; via?: string; tracked?: boolean;
    rejected_by?: string; rejected_reason?: string | null;
    expired_reason?: string;
    tracking?: { opens?: number; clicks?: number; reads?: number; deliveries?: number };
  } | null;
}

export interface CommsMessage {
  id: string;
  direction: string; // inbound | outbound
  channel: string;
  thread_ref: string | null;
  contact_id: string | null;
  outreach_id: string | null;
  received_at: string;
  edited_by_human: boolean | null;
}

export interface CommsReceipt {
  message_id: string | null;
  outreach_id: string | null;
  kind: "delivered" | "opened" | "clicked" | "read" | "bounced" | "failed";
  occurred_at: string;
}

/* ───────────────────────── the receipt strip ───────────────────────── */

export interface StripStep {
  step: "drafted" | "approved" | "sent" | "delivered" | "opened" | "clicked" | "replied";
  at: string | null;
  /** When the step could not be tracked for this message (hand-sent has no
   *  draft, email has no delivered signal) it is greyed WITH the reason —
   *  never silently absent (X25.5 asymmetric coverage, stated in the product). */
  greyed: string | null;
  count?: number; // opened ×N
}

export function receiptStrip(
  outreach: CommsOutreach | null,
  receipts: CommsReceipt[],
  repliedAt: string | null,
  channel: string,
  /** The message's own received_at — the honest `sent` date for a hand-sent
   *  row (bounty L3: the earliest RECEIPT dates the send by the vendor's
   *  clock, which can precede the real one). */
  messageAt?: string,
): StripStep[] {
  const at = (kind: CommsReceipt["kind"]) =>
    receipts.filter((r) => r.kind === kind).map((r) => r.occurred_at).sort()[0] ?? null;
  const count = (kind: CommsReceipt["kind"]) => receipts.filter((r) => r.kind === kind).length;
  const handSent = !outreach;
  const isEmail = channel === "email";
  const opens = count("opened");
  return [
    { step: "drafted", at: outreach?.created_at ?? null, greyed: handSent ? "sent by hand — no draft exists" : null },
    { step: "approved", at: outreach?.approved_at ?? null, greyed: handSent ? "sent by hand — no approval exists" : null },
    { step: "sent", at: outreach?.sent_at ?? messageAt ?? (receipts.length ? receipts.map((r) => r.occurred_at).sort()[0] : null), greyed: null },
    {
      step: "delivered",
      at: at("delivered"),
      greyed: isEmail && !at("delivered") ? "not tracked on email — the vendor has no delivered signal" : null,
    },
    { step: "opened", at: at("opened"), count: opens || undefined, greyed: null },
    { step: "clicked", at: at("clicked"), greyed: null },
    { step: "replied", at: repliedAt, greyed: null },
  ];
}

/* ───────────────────────── reply detection ───────────────────────── */

/** A thread is replied when an INBOUND message exists after the send: on one
 *  of OUR send's thread_refs, or from the same contact ON THE SAME CHANNEL
 *  the outreach went out on. A reply from the contact on a DIFFERENT channel
 *  is engagement, not provably an answer to this message — the folder shows
 *  it in the thread either way, but the queue must not drop a warmed lead on
 *  the strength of an unrelated WhatsApp. Receipts never answer this — only
 *  a reply moves anything (X25.5). When via is unknown the contact match is
 *  permissive (best available), never restrictive. */
export function detectReply(
  outreach: CommsOutreach,
  inbound: CommsMessage[],
  ourOutbound: CommsMessage[] = [],
): string | null {
  if (!outreach.sent_at) return null;
  const sentAt = Date.parse(outreach.sent_at);
  // bounty L1: a malformed sent_at must not answer the question AT ALL — the
  // `<=` time gate inverts on NaN and every inbound (even pre-send) became a
  // "reply", silently emptying the queue
  if (!Number.isFinite(sentAt)) return null;
  const ourRefs = new Set(ourOutbound.map((m) => m.thread_ref).filter((r): r is string => !!r));
  const via = outreach.meta?.via;
  const hit = inbound
    .filter((m) => {
      if (Date.parse(m.received_at) <= sentAt) return false;
      if (m.thread_ref && ourRefs.has(m.thread_ref)) return true;
      if (outreach.contact_id && m.contact_id === outreach.contact_id && (!via || m.channel === via)) return true;
      return false;
    })
    .map((m) => m.received_at)
    .sort()[0];
  return hit ?? null;
}

/* ───────────────────────── the follow-up queue ───────────────────────── */

export type QueueSituation = "warmed" | "seen_once" | "never_seen";

export interface QueueItem {
  outreach_id: string;
  company_id: string | null;
  contact_id: string | null;
  situation: QueueSituation;
  sent_at: string;
  opens: number;
  suggested_action: string;
  reason: string;
}

/** The two situations the SOW names, plus the honest middle. T = the row's
 *  own cooldown (72h from send) — "past T" is per-row, not a magic constant.
 *
 *  `opensByOutreach` (bounty M1): the LEDGER's open counts. The folder's
 *  thread rollups count message_receipts rows; a queue reading the jsonb
 *  rollup instead provably contradicts the screen above it (the rollup write
 *  can fail after the ledger insert, and the seen-array caps at 50). X25.4
 *  names the table the ledger of record — when the map is supplied it WINS;
 *  the jsonb rollup is the fallback cache for callers without receipts. */
export function followUpQueue(
  sent: CommsOutreach[],
  replies: Map<string, string | null>, // outreach_id → first reply at
  nowIso: string,
  opensByOutreach?: Map<string, number>,
): QueueItem[] {
  const now = Date.parse(nowIso);
  const items: QueueItem[] = [];
  for (const o of sent) {
    if (o.status !== "sent" || !o.sent_at) continue;
    if (replies.get(o.id)) continue; // a reply ENDS the follow-up question
    const opens = opensByOutreach?.get(o.id) ?? o.meta?.tracking?.opens ?? 0;
    const cd = o.cooldown_until ? Date.parse(o.cooldown_until) : NaN;
    // bounty L2: a malformed cooldown must degrade to the 72h fallback, never
    // to silence — a queue that exists to surface due work may not swallow it
    const t = Number.isFinite(cd) ? cd : Date.parse(o.sent_at) + 72 * 3600_000;
    const pastT = now >= t;
    if (opens >= 2) {
      items.push({
        outreach_id: o.id, company_id: o.counterparty_id, contact_id: o.contact_id,
        situation: "warmed", sent_at: o.sent_at, opens,
        suggested_action: "follow up now — a call or WhatsApp lands while it's warm",
        reason: `opened ${opens}× since send, no reply — they keep re-reading it (an open is a pixel fetch, but ${opens}× is not a prefetch pattern)`,
      });
    } else if (opens === 1 && pastT) {
      items.push({
        outreach_id: o.id, company_id: o.counterparty_id, contact_id: o.contact_id,
        situation: "seen_once", sent_at: o.sent_at, opens,
        suggested_action: "follow up — a short nudge",
        reason: "opened once, no reply, past the cooldown — seen, not answered",
      });
    } else if (opens === 0 && pastT) {
      items.push({
        outreach_id: o.id, company_id: o.counterparty_id, contact_id: o.contact_id,
        situation: "never_seen", sent_at: o.sent_at, opens,
        suggested_action: "follow up on a different angle or channel — the contact graph may hold a better address",
        reason: "no open on record past the cooldown — and no open is never evidence of no read (images blocked reads clean); it IS evidence the follow-up can't reference their reading",
      });
    }
    // opens <= 1 and not yet past T: too early — the queue is for due work
  }
  // Ordering derived from receipts alone: warm first, then by opens, then
  // oldest send. No price, no willingness, no relationship metric — X25.5.
  const rank: Record<QueueSituation, number> = { warmed: 0, seen_once: 1, never_seen: 2 };
  return items.sort((a, b) =>
    rank[a.situation] - rank[b.situation] || b.opens - a.opens || Date.parse(a.sent_at) - Date.parse(b.sent_at),
  );
}

/* ───────────────────────── wave state / why-not-sent ───────────────────────── */

/** "Nothing sent must always be explicable in one line" (X26). */
export function whyNotSent(
  o: CommsOutreach,
  staggerOpen: boolean,
  nowIso: string,
): string | null {
  switch (o.status) {
    case "sent": return null;
    case "proposed": {
      const ageDays = o.created_at ? Math.max(0, Math.floor((Date.parse(nowIso) - Date.parse(o.created_at)) / 86_400_000)) : null;
      return `awaiting approval${ageDays != null ? ` (${ageDays}d old — expires at 14)` : ""} — nothing sends without the human gate`;
    }
    case "approved":
      return (o.wave ?? 1) <= 1 || staggerOpen
        ? "approved — in the send queue (the hourly worker drains it)"
        : `wave ${o.wave} waits for the wave-1 stagger (24h after the latest wave-1 send)`;
    case "sending":
      return "sending now — claimed by the send worker (a claim older than 1h recovers automatically)";
    case "blocked":
      return "blocked by the outreach guardrails — the reasons are in the audit log";
    case "rejected":
      return `rejected${o.meta?.rejected_reason ? `: ${o.meta.rejected_reason}` : " — no reason recorded"}`;
    case "expired":
      return o.meta?.expired_reason ?? "expired — no approval within 14d";
    default:
      return `state "${o.status}" — not a lifecycle value this folder knows`;
  }
}

/* ───────────────────────── small derivations ───────────────────────── */

/** Channel mix across the company's threads — counts of messages per channel. */
export function channelMix(messages: CommsMessage[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of messages) out[m.channel] = (out[m.channel] ?? 0) + 1;
  return out;
}

/** The wave-1 stagger (X16.6): open when no wave-1 send exists yet or the
 *  latest is older than 24h. Counts ONLY wave === 1 sends — the worker's
 *  stagger query is `.eq("wave", 1)` (verify NEW-4): a legacy null-wave send
 *  must not hold the folder's stagger closed while the worker's reads open,
 *  or the "waits for the stagger" line lies. */
export function waveStaggerOpen(sentWave1: CommsOutreach[], nowIso: string): boolean {
  const latest = sentWave1
    .filter((o) => o.status === "sent" && o.wave === 1 && o.sent_at)
    .map((o) => Date.parse(o.sent_at!))
    .sort((a, b) => b - a)[0];
  return latest == null || Date.parse(nowIso) - latest > 24 * 3600_000;
}
