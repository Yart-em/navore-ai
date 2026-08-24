import { supabaseAdmin } from "@/lib/supabase-admin";
import type { SupabaseClient } from "@supabase/supabase-js";
import { selectSendChannel } from "@/lib/contacts/channels";
import { rankContactsForOutreach } from "@/lib/contacts/reply-status";
import { appendAuditLog } from "@/lib/audit";
import { unipileBase } from "@/lib/unipile-connect";
import { recordOutboundMessage, draftGeneratedBy } from "@/lib/outreach/record";

/**
 * Outreach send worker (SOW F5 + Phase 3 exit): the ONLY door from
 * approved drafts to the outside world. Nothing sends that is not
 * status='approved' with a named approver on record.
 *
 * Never double-sends: the provider message id is stored on the log row; a
 * retry after a provider success + DB failure sees the id and skips the send
 * (the provider is the source of truth for "was it sent").
 *
 * X25.2 — the three defects that made tracking a no-op are fixed here:
 *   1. Email goes to Unipile's EMAIL endpoint (`POST /api/v1/emails` — a
 *      different controller from chat, verified against the vendor docs
 *      2026-07-30), not `/messages`.
 *   2. `tracking_options` rides the send (opens/links are opt-in per message;
 *      `label` = the outreach_log.id — the correlation handle the webhook
 *      echoes back).
 *   3. The email response has no `message_id` — it is
 *      `{object:"EmailSent", tracking_id, provider_id, provider_immutable_id}`,
 *      and all three are stored. Mail receipts join on `tracking_id`, chat
 *      receipts on `message_id` (`provider_message_id` stays the chat key).
 */

export class SendNotConfigured extends Error {
  constructor() {
    super("UNIPILE_API_KEY not configured — the send path is closed");
    this.name = "SendNotConfigured";
  }
}

/** X33.2: the provider re-minted the account's id on a silent reconnect —
 *  sends against the stored one 404 "Account not found". Surfaced as its own
 *  class: it is a RECONNECT-REQUIRED signal, never a generic send error. */
export class ReconnectRequired extends Error {
  constructor(detail: string) {
    super(`reconnect required — the provider no longer knows this account id (X33.2): ${detail}`);
    this.name = "ReconnectRequired";
  }
}

/**
 * X33.3: Unipile's `body` is HTML — plain text arrives as ONE unbroken block
 * (four live emails went out unformatted before this was caught). Outbound
 * composes HTML, deterministically: escaped, paragraphs on blank lines,
 * <br> on single newlines. The broker's draft text is never interpreted as
 * markup — everything is entity-escaped first.
 */
export function textToHtml(text: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return text
    .split(/\n{2,}/)
    .map((p) => `<p>${esc(p.trim()).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

export interface SendTarget {
  account_id: string;
  to: string; // email address or wa handle
  via: "email" | "whatsapp";
}

/**
 * X55.3 — WhatsApp-primary is real in the PRODUCT lane (Artem, 2026-08-24):
 * X42.12 wins over X25.3's "stays false" gate. The DEFAULT is ON.
 *
 * The gate's history, kept because the wall it built still stands: the flag
 * was set deliberately (session `eval`, 2026-07-26) after `/connect` promised
 * "read-and-draft only — Navore will never send from it" while this worker
 * picked whatever active account came back first and `resolveTarget` fell
 * through to `via: "whatsapp"`. The own-channel wall (the account's channel
 * MUST match the target's — resolveTarget/resolveQueuedChannel) was the
 * structural fix; it applies unchanged with the flag on, as does the review
 * buffer (meta.send_after, X42.17(c)).
 *
 * With the default ON: a WA-queued draft honored per X55.11 sends via the WA
 * account path, and the X42.12(b) shadow on every email to a WA-known
 * counterparty SENDS (wa_shadow_sent) instead of parking (wa_shadow_deferred).
 * `WHATSAPP_OUTBOUND_ENABLED=false` remains the deliberate env override (a
 * Vercel var — a pause is an ops decision, not a redeploy): while false the
 * defer is NAMED on the run stats, never a silent park and NEVER an email
 * substitution.
 *
 * Read at CALL TIME, not import time, so a test pins both states in one
 * process (and a reused lambda honors the current env). X25's receipts note
 * still stands: message_read/message_delivered arrive for anything sent from
 * the connected account, including what the broker typed on their own phone.
 */
export function waOutboundEnabled(): boolean {
  return process.env.WHATSAPP_OUTBOUND_ENABLED !== "false";
}

/** The WA-shadow target for an email send (X42.12(b)): the desk's PRIMARY
 *  lane is WhatsApp — when the counterparty's number is known, the email
 *  carries the terms and a short WA message carries the nudge. */
export function waShadowTarget(
  contact: { channel_ids?: { email?: unknown[]; wa?: (string | { v: string; type?: string })[]; tg?: unknown[] } } | null,
  accounts: { provider_account_id: string; channel?: string }[] | { provider_account_id: string; channel?: string } | null,
): SendTarget | null {
  if (!contact || !accounts) return null;
  const list = Array.isArray(accounts) ? accounts : [accounts];
  const waAccount = list.find((a) => a.channel === "whatsapp") ?? null;
  if (!waAccount) return null;
  const pick = selectSendChannel(contact.channel_ids as never, "wa");
  if (!pick) return null;
  return { account_id: waAccount.provider_account_id, to: pick.value, via: "whatsapp" };
}

/** X42.12(b): email channels but NO wa channel — a harvesting gap to close,
 *  not a finished contact. */
export function emailOnlyHarvestGap(
  contact: { channel_ids?: { email?: unknown[]; wa?: unknown[] } } | null,
): boolean {
  if (!contact?.channel_ids) return false;
  return (contact.channel_ids.email?.length ?? 0) > 0 && (contact.channel_ids.wa?.length ?? 0) === 0;
}

/** The v1 shadow text — the email carries the quotable terms, this carries
 *  the nudge (the composer lane can replace the template later). */
export function waShadowText(subject: string): string {
  const s = subject.trim().replace(/\s+/g, " ").slice(0, 120);
  return `Re: ${s} — just emailed you the details. Any questions, I'm here.`;
}

/**
 * Resolve the counterparty's contact into a sendable channel.
 *
 * The sending account must be on the SAME channel as the target: a WhatsApp
 * account id with an email address is a provider error, and an email account id
 * with a wa handle is worse — it is the mismatch that made "we never send from
 * WhatsApp" untrue in the first place.
 */
export function resolveTarget(
  contact: { channel_ids?: { email?: (string | { v: string; status?: string })[]; wa?: (string | { v: string; type?: string })[]; tg?: unknown[] } } | null,
  accounts: { provider_account_id: string; channel?: string }[] | { provider_account_id: string; channel?: string } | null,
): SendTarget | null {
  if (!contact || !accounts) return null;
  const list = Array.isArray(accounts) ? accounts : [accounts];
  /*
   * NO FALLBACK. `channel ?? "email"` made an account with the column
   * unselected impersonate an email account — so a caller that forgot to select
   * it would send through a personal WhatsApp account id, which is precisely
   * the mismatch two lines above say this function exists to prevent, and the
   * ban risk /connect promises against. `channel` is `not null` in 0002; an
   * absent one means the CALLER is wrong, and the safe reading of a wrong
   * caller is "no account on this channel".
   */
  const on = (ch: string) => list.find((a) => a.channel === ch) ?? null;

  // X24.1/X25.5: quality-aware pick — deliverable/unknown email over a dead
  // one; an address whose mail BOUNCED is never re-picked (acceptance #6).
  // WhatsApp requires a re-classified MOBILE, a landline is not a fallback.
  const emailAccount = on("email");
  if (emailAccount) {
    const pick = selectSendChannel(contact.channel_ids as never, "email");
    if (pick) return { account_id: emailAccount.provider_account_id, to: pick.value, via: "email" };
  }

  const waAccount = on("whatsapp");
  if (waAccount && waOutboundEnabled()) {
    const pick = selectSendChannel(contact.channel_ids as never, "wa");
    if (pick) return { account_id: waAccount.provider_account_id, to: pick.value, via: "whatsapp" };
  }
  return null;
}

/** X55.11: the outcome of honoring a queued channel — a target, or the NAMED
 *  refusal when the channel cannot be honored. `refusal: null` with a null
 *  target is the plain "no target" case (missing contact/accounts), not a
 *  channel conflict. */
export interface ChannelResolution {
  target: SendTarget | null;
  refusal: string | null;
}

/**
 * X55.11 (the X55.3 defect, fixed here): a desk-queued draft carries its
 * channel in `meta.channel` ("whatsapp" | "email", written by MCP
 * queue_message) — and `resolveTarget` never read it, so a WhatsApp-queued
 * draft silently went out BY EMAIL. Channel choice is now honored or refused
 * loudly, NEVER substituted:
 *   - "whatsapp" resolves ONLY a WA account + a re-classified mobile (the
 *     X42.33(e) sendable rule), and only while outbound WA is enabled —
 *     X55.3 made that the default — otherwise a named refusal, not an email;
 *   - "email" resolves ONLY an email account + a deliverable address —
 *     otherwise a named refusal, not a WA send;
 *   - a row WITHOUT meta.channel (every pre-X55.11 proposal, campaign rows)
 *     resolves channel-agnostically through resolveTarget, unchanged.
 */
export function resolveQueuedChannel(
  contact: { channel_ids?: { email?: (string | { v: string; status?: string })[]; wa?: (string | { v: string; type?: string })[]; tg?: unknown[] } } | null,
  accounts: { provider_account_id: string; channel?: string }[] | { provider_account_id: string; channel?: string } | null,
  channel: "email" | "whatsapp",
  /** The WA product gate — read from the env at call time by default (X55.3:
   *  ON unless WHATSAPP_OUTBOUND_ENABLED=false); an explicit parameter so a
   *  test pins a state directly (the authorizeIngest env-param pattern). */
  waEnabled: boolean = waOutboundEnabled(),
): ChannelResolution {
  if (!contact || !accounts) return { target: null, refusal: null };
  const list = Array.isArray(accounts) ? accounts : [accounts];
  if (channel === "whatsapp") {
    const waAccount = list.find((a) => a.channel === "whatsapp") ?? null;
    if (!waAccount) {
      return { target: null, refusal: "queued for WhatsApp but this tenant has no active WhatsApp account — refusing to substitute email" };
    }
    if (!waEnabled) {
      return { target: null, refusal: "queued for WhatsApp but outbound WhatsApp is disabled (WHATSAPP_OUTBOUND_ENABLED=false — the X55.3 default is ON; the override is deliberate) — refusing to substitute email" };
    }
    const pick = selectSendChannel(contact.channel_ids as never, "wa");
    if (!pick) {
      return { target: null, refusal: "queued for WhatsApp but the contact has no re-classified MOBILE number (a landline is not a fallback) — refusing to substitute email" };
    }
    return { target: { account_id: waAccount.provider_account_id, to: pick.value, via: "whatsapp" }, refusal: null };
  }
  const emailAccount = list.find((a) => a.channel === "email") ?? null;
  if (!emailAccount) {
    return { target: null, refusal: "queued for email but this tenant has no active email account — refusing to substitute WhatsApp" };
  }
  const pick = selectSendChannel(contact.channel_ids as never, "email");
  if (!pick) {
    return { target: null, refusal: "queued for email but the contact has no deliverable address (dead/legacy addresses are a hard stop, X24.1/X48) — refusing to substitute WhatsApp" };
  }
  return { target: { account_id: emailAccount.provider_account_id, to: pick.value, via: "email" }, refusal: null };
}

/** X25.6: the tracking posture for one send. `null` = the tenant turned
 *  tracking off — tracking_options is then omitted ENTIRELY (never
 *  `{opens:false}`; an untracked message must survive at the send-worker
 *  level, X25.7). */
export interface TrackingPosture {
  opens: boolean;
  links: boolean;
  /** The correlation handle the webhook echoes back — the outreach_log.id. */
  label: string;
}

/**
 * The request a send WOULD make — pure, so the X25.2 defects (wrong endpoint,
 * missing tracking_options, no join key) are pinned by tests that run the
 * decision, not by a source scan.
 *
 * Verified against Unipile's live docs 2026-07-30 (docs/send-email +
 * docs/tracking-email): email is `POST /api/v1/emails` with
 * `to: [{identifier, display_name?}]`, `subject`, `body`, and
 * `tracking_options: {opens, links, label}` on THAT endpoint only; chat is
 * `POST /api/v1/messages` with `to` as a bare string. Click tracking defaults
 * OFF (X25.6): a firm offer carrying a marketing-tracker domain reads as a
 * blast to a shipbroker; the white-label CNAME needs manual vendor
 * authorisation, so it is lead-time, not a config flip.
 */
export function buildSendRequest(
  target: SendTarget,
  subject: string,
  text: string,
  tracking: TrackingPosture | null,
): { path: string; body: Record<string, unknown> } {
  if (target.via === "email") {
    return {
      path: "/emails",
      body: {
        account_id: target.account_id,
        to: [{ identifier: target.to }],
        subject,
        body: textToHtml(text), // X33.3 — the email controller's body is HTML
        ...(tracking
          ? { tracking_options: { opens: tracking.opens, links: tracking.links, label: tracking.label } }
          : {}),
      },
    };
  }
  return {
    path: "/messages",
    body: { account_id: target.account_id, to: target.to, text },
  };
}

export interface SendProviderIds {
  /** Chat sends only — the join key for message_read/delivered receipts. */
  message_id?: string;
  /** Mail sends — the join key for mail_opened/mail_link_clicked receipts. */
  tracking_id?: string;
  provider_id?: string;
  /** Outlook-specific; the only stable handle there. */
  provider_immutable_id?: string;
}

export async function sendViaUnipile(
  target: SendTarget,
  subject: string,
  text: string,
  tracking: TrackingPosture | null,
): Promise<SendProviderIds> {
  const apiKey = process.env.UNIPILE_API_KEY;
  if (!apiKey) throw new SendNotConfigured();
  // Unipile issues a per-account DSN; a hardcoded public host silently sends
  // from the wrong place. One resolver, every call site.
  const req = buildSendRequest(target, subject, text, tracking);
  const res = await fetch(`${unipileBase()}${req.path}`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: { "x-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify(req.body),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    // X33.2: a re-minted account id 404s as "Account not found" — that is a
    // reconnect-required signal with its own name, never a generic send error
    if (res.status === 404 || /account not found/i.test(detail)) {
      throw new ReconnectRequired(`${res.status}: ${detail}`);
    }
    throw new Error(`Unipile send ${res.status}: ${detail}`);
  }
  const payload = (await res.json()) as Record<string, unknown>;
  /*
   * The response shapes differ BY CONTROLLER (docs-verified 2026-07-30):
   *   email  → {object: "EmailSent", tracking_id, provider_id, provider_immutable_id}
   *   chat   → {message_id} (fall back to id)
   * The old code looked for message_id on an EmailSent and THREW "returned no
   * message id" on every email — defect X25.2.3. Require the id the channel's
   * receipts join on; name the keys we did get when none fits.
   */
  if (target.via === "email") {
    const ids: SendProviderIds = {
      tracking_id: typeof payload.tracking_id === "string" ? payload.tracking_id : undefined,
      provider_id: typeof payload.provider_id === "string" ? payload.provider_id : undefined,
      provider_immutable_id: typeof payload.provider_immutable_id === "string" ? payload.provider_immutable_id : undefined,
    };
    if (!ids.tracking_id && !ids.provider_id) {
      throw new Error(`Unipile email send returned no tracking_id/provider_id (got keys: ${Object.keys(payload).join(", ") || "none"})`);
    }
    return ids;
  }
  const messageId = typeof payload.message_id === "string" ? payload.message_id
    : typeof payload.id === "string" ? payload.id : undefined;
  if (!messageId) throw new Error(`Unipile chat send returned no message id (got keys: ${Object.keys(payload).join(", ") || "none"})`);
  return { message_id: messageId };
}

export interface SendStats {
  scanned: number;
  sent: number;
  skipped_no_target: number;
  already_sent: number;
  /** Skipped because WHATSAPP_OUTBOUND_ENABLED is off, not because of missing data. */
  skipped_whatsapp_gated?: number;
  /** X55.11: a queued channel (meta.channel) could not be honored and the row
   *  was REFUSED by name — never substituted to the other channel. */
  channel_refusals?: number;
  /** X42.12(b): the WA shadow went out (outbound enabled). */
  wa_shadow_sent?: number;
  /** X42.12(b): a WA number was known but outbound is disabled — counted, never silent. */
  wa_shadow_deferred?: number;
  /** X42.12(b): email-only contacts — the harvesting gap, not a finished contact. */
  harvest_gap?: number;
  /** X42.15(d): campaign_send stubs linked to their company at send time. */
  stubs_linked?: number;
  /** X25.3: proposals expired this run (terminal state, draft recorded). */
  expired?: number;
  /** H1: stale 'sending' claims recovered — bookkeeping completed vs requeued. */
  claims_completed?: number;
  claims_requeued?: number;
  /** X33.2: sends refused by the provider as account-unknown — the account
   *  needs a human reconnect, named so /ops can show it apart from errors. */
  reconnect_required?: number;
  errors: string[];
  not_configured: boolean;
}

const COOLDOWN_HOURS = 72;
/** X25.3: a proposal nobody approved within this window EXPIRES — a terminal
 *  state, recorded with its draft, so the folder can show what was never said
 *  and why. 14 days is the chosen desk cadence, named here because "bounded"
 *  with no number is how the X21.7 budget book got written. */
export const PROPOSAL_TTL_DAYS = 14;

/*
 * X25.3 — the expiry pass, extracted so tests can EXECUTE it (and because the
 * bounty M1 cascade lived here: the conditional flip matched 0 rows on a
 * concurrent approval and the record landed anyway — poisoning the
 * idempotency check the real send's record then hit, and starving the echo
 * reconcile of ids. The flip now selects, and 0 rows means NO record).
 */
export async function expireStaleProposals(
  db: SupabaseClient,
  limit = 50,
): Promise<{ count: number; errors: string[] }> {
  const out = { count: 0, errors: [] as string[] };
  const expireBefore = new Date(Date.now() - PROPOSAL_TTL_DAYS * 86_400_000).toISOString();
  const { data: stale, error: staleErr } = await db
    .from("outreach_log")
    .select("id, tenant_id, counterparty_id, contact_id, meta, created_at")
    .eq("status", "proposed")
    .lt("created_at", expireBefore)
    .limit(limit);
  if (staleErr) throw new Error(`expiry scan: ${staleErr.message}`);
  for (const p of stale ?? []) {
    const meta = (p.meta as Record<string, unknown> | null) ?? {};
    const draft = meta.draft as { subject?: string; text?: string } | undefined;
    const now = new Date().toISOString();
    const { data: flipped, error: expErr } = await db
      .from("outreach_log")
      .update({
        status: "expired",
        meta: { ...meta, expired_at: now, expired_reason: `no approval within ${PROPOSAL_TTL_DAYS}d` },
      })
      .eq("id", p.id)
      .eq("status", "proposed") // a concurrent approval wins; the flip is conditional
      .select("id");
    if (expErr) { out.errors.push(`${p.id}: expire failed — ${expErr.message}`); continue; }
    if (!flipped?.length) continue; // M1: the approval won — NO record, NO count
    if (draft?.text) {
      try {
        await recordOutboundMessage(db, {
          tenantId: p.tenant_id as string, outreachId: p.id as string,
          contactId: (p.contact_id as string | null) ?? null,
          // X55.3: the expiry record carries the proposal's OWN channel — a
          // WA-queued draft (meta.channel, X55.11) that expires was never an
          // email proposal.
          channel: meta.channel === "whatsapp" ? "whatsapp" : "email",
          proposed: { subject: draft.subject, text: draft.text },
          sent: null, providerIds: null,
          generatedBy: draftGeneratedBy(draft),
          editedByHuman: meta.edited_by_human === true,
          terminal: "expired", at: now,
        });
      } catch (e) { out.errors.push(`${p.id}: expired but the record failed — ${(e as Error).message}`); }
    }
    out.count++;
  }
  return out;
}

/** The id fields the outreach meta carries, picked from a provider-ids bundle
 *  (mail and chat keys differ — X25.2.3). */
function idMeta(ids: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (ids.message_id) out.provider_message_id = ids.message_id;
  if (ids.tracking_id) out.tracking_id = ids.tracking_id;
  if (ids.provider_id) out.provider_id = ids.provider_id;
  if (ids.provider_immutable_id) out.provider_immutable_id = ids.provider_immutable_id;
  return out;
}

/** A claim goes stale after an hour: a healthy send takes seconds (the
 *  provider call has a 30 s timeout), so a claim older than this is a crashed
 *  worker, never a slow one. */
export const CLAIM_STALE_MS = 3_600_000;

/*
 * H1 recovery — rows wedged in 'sending' by a worker that died mid-flight.
 *
 * The record decides: if the provider took it AND recordOutboundMessage
 * landed before the crash, the messages row carries the provider ids and only
 * the bookkeeping is missing — COMPLETE it, never re-send. No record means
 * the provider response never reached the recorder; the row requeues to
 * 'approved'.
 *
 * The irreducible window, named: the provider took the mail and the process
 * died before its own DB write — no vendor idempotency key exists to close
 * it, so a requeue MAY re-send once. The window is milliseconds and this
 * recovery is what bounds it; sending without a claim (the old code) was the
 * same window held open for a whole failure plus an hour.
 */
export async function recoverStaleClaims(
  db: SupabaseClient,
  limit = 50,
): Promise<{ completed: number; requeued: number; errors: string[] }> {
  const out = { completed: 0, requeued: 0, errors: [] as string[] };
  const staleBefore = new Date(Date.now() - CLAIM_STALE_MS).toISOString();
  const { data: stale, error } = await db
    .from("outreach_log")
    .select("id, tenant_id, counterparty_id, contact_id, meta")
    .eq("status", "sending")
    .lt("meta->>sending_at", staleBefore)
    .limit(limit);
  if (error) throw new Error(`stale-claim scan: ${error.message}`);
  for (const row of stale ?? []) {
    const meta = (row.meta as Record<string, unknown> | null) ?? {};
    const { data: rec, error: recErr } = await db
      .from("messages")
      .select("id, provider_ids, received_at")
      .eq("outreach_id", row.id)
      .eq("direction", "outbound")
      .not("provider_ids", "is", null)
      .limit(1)
      .maybeSingle();
    if (recErr) { out.errors.push(`${row.id}: stale-claim record read: ${recErr.message}`); continue; }
    if (rec) {
      const ids = (rec.provider_ids ?? {}) as Record<string, string>;
      /*
       * Verify-NEW-2: a crash-recovered send must look EXACTLY like a
       * completed one — the first version restored only ids + sent_at, and
       * the bounce loop reads meta.to, so a bounce on a recovered send
       * silently never marked the address undeliverable. `via` and `tracked`
       * derive honestly from the ids (a chat send returns message_id; a
       * tracked mail send returns tracking_id); `to` is re-resolved through
       * the same deterministic path the send took — when that is no longer
       * possible it is NAMED, not guessed.
       */
      const [{ data: contact }, { data: accounts }] = await Promise.all([
        row.contact_id
          ? db.from("contacts").select("id, channel_ids, reply_status").eq("id", row.contact_id).limit(1).maybeSingle()
          : db.from("contacts").select("id, channel_ids, reply_status").eq("company_id", row.counterparty_id).limit(50)
              .then((r) => ({ data: (rankContactsForOutreach((r.data ?? []) as { id: string; channel_ids?: never; reply_status: string | null }[])[0] ?? null) as { id: string; channel_ids?: never } | null, error: r.error })),
        db.from("channel_accounts").select("provider_account_id, channel").eq("tenant_id", row.tenant_id).eq("status", "active"),
      ]);
      const target = resolveTarget(contact, accounts);
      const sentAt = rec.received_at as string;
      const { error: upErr } = await db
        .from("outreach_log")
        .update({
          status: "sent",
          sent_at: sentAt,
          cooldown_until: new Date(Date.parse(sentAt) + COOLDOWN_HOURS * 3600_000).toISOString(),
          meta: {
            ...meta,
            ...idMeta(ids),
            message_id: rec.id,
            via: ids.message_id ? "whatsapp" : "email",
            tracked: Boolean(ids.tracking_id),
            ...(target ? { to: target.to } : { recovered_target_unresolved: true }),
            sending_at: null,
            recovered_from_stale_claim: true,
          },
        })
        .eq("id", row.id)
        .eq("status", "sending");
      if (upErr) out.errors.push(`${row.id}: stale-claim completion: ${upErr.message}`);
      else out.completed++;
    } else {
      const { error: upErr } = await db
        .from("outreach_log")
        .update({
          status: "approved",
          meta: { ...meta, sending_at: null, claim_requeued_at: new Date().toISOString() },
        })
        .eq("id", row.id)
        .eq("status", "sending");
      if (upErr) out.errors.push(`${row.id}: stale-claim requeue: ${upErr.message}`);
      else out.requeued++;
    }
  }
  return out;
}

export async function runOutreachSend(limit = 10, dbOverride?: SupabaseClient): Promise<SendStats> {
  const db = dbOverride ?? supabaseAdmin();
  const stats: SendStats = { scanned: 0, sent: 0, skipped_no_target: 0, already_sent: 0, errors: [], not_configured: false };

  // H1: recover claims a crashed worker left behind, THEN expire stale
  // proposals, THEN send. Order matters — a recovered-to-approved row is a
  // normal send candidate this same run.
  const recovered = await recoverStaleClaims(db);
  stats.claims_completed = recovered.completed;
  stats.claims_requeued = recovered.requeued;
  stats.errors.push(...recovered.errors);

  const expired = await expireStaleProposals(db);
  stats.expired = expired.count;
  stats.errors.push(...expired.errors);

  // X16.6: waves order the queue — wave 1 (rings 0–1 + mailbox-known) first,
  // then wave 2, then 3. A later wave unlocks when no earlier-wave row is due
  // OR the stagger (24 h since the LATEST wave-1 send) has passed.
  const WAVE_STAGGER_HOURS = 24;
  // X42.17(c): the review buffer — an MCP-queued draft carries meta.send_after
  // (default +30min) and is invisible to this claim until then. Rows without
  // the key (every pre-MCP proposal) claim exactly as before. PostgREST ANDs
  // the or= with the filters above, so this composes as
  // (approved ∧ unsent) ∧ (send_after null ∨ send_after ≤ now).
  const sendAfterNow = new Date().toISOString();
  const { data: rows, error } = await db
    .from("outreach_log")
    // outreach_log has created_at since 0064 — order by wave then id; uuid order
    // within a wave is arbitrary but stable enough for a FIFO-ish drain.
    .select("id, tenant_id, counterparty_id, contact_id, imo, cargo_order_id, approved_by, wave")
    .eq("status", "approved")
    .is("sent_at", null)
    .or(`meta->>send_after.is.null,meta->>send_after.lte.${sendAfterNow}`)
    .order("wave", { ascending: true })
    .order("id", { ascending: true })
    .limit(limit * 2);
  if (error) throw new Error(`approved fetch: ${error.message}`);
  const { data: wave1Sends, error: w1Err } = await db
    .from("outreach_log")
    .select("tenant_id, sent_at")
    .eq("wave", 1)
    .not("sent_at", "is", null)
    .order("sent_at", { ascending: false })
    .limit(200);
  if (w1Err) throw new Error(`wave-1 stagger read: ${w1Err.message}`);
  /*
   * Bounty M2 (X26 round): the stagger is PER TENANT. It was computed from
   * the latest wave-1 send across ALL tenants (service role, no filter) — so
   * one busy tenant's cadence suppressed every OTHER tenant's wave-2s, and
   * the /comms folder's tenant-scoped "in the send queue" line contradicted
   * the worker on exactly the promise "nothing sent must always be
   * explicable in one line". (desc order — the first row per tenant is its
   * latest; sent_at-null rows are excluded by the query and, defensively,
   * by the Number.isFinite guard.)
   *
   * The 200-row window, named (verify NEW-3): if 200 wave-1 sends land across
   * the deploy newer than a tenant's latest, that tenant falls out of the
   * window and its stagger reads OPEN — wave-2 goes out up to 24h early.
   * That is the fail-OPEN direction (a pacing violation, never a wrong
   * recipient), accepted: the pre-fix behavior in the same scenario was
   * global suppression for everyone, and 200 wave-1 sends per 24h is a
   * scale-era problem (hourly worker × limit 10).
   */
  const latestWave1ByTenant = new Map<string, number>();
  for (const r of wave1Sends ?? []) {
    const t = r.tenant_id as string;
    const at = Date.parse(r.sent_at as string);
    if (!latestWave1ByTenant.has(t) && Number.isFinite(at)) latestWave1ByTenant.set(t, at);
  }
  const staggerOpenFor = (tenantId: string): boolean => {
    const latest = latestWave1ByTenant.get(tenantId);
    return latest == null || Date.now() - latest > WAVE_STAGGER_HOURS * 3600_000;
  };
  const due = (rows ?? []).filter((r) => (r.wave as number) <= 1 || staggerOpenFor(r.tenant_id as string));

  /*
   * The budget counts ATTEMPTS THAT COULD SEND, not rows examined.
   *
   * A skipped row is never mutated — status stays `approved`, `sent_at` stays
   * null — so it is re-fetched every hour at the same position in a stable
   * `order("id")`. With `.slice(0, limit)` the worker then scans the same
   * unsendable rows forever and never reaches a sendable one: outbound stops
   * dead, with `sent: 0` and no errors, which reads as an idle desk rather than
   * a wedged one. The `limit * 2` fetch above was written to absorb skips and
   * the slice threw the headroom away.
   *
   * WHATSAPP_OUTBOUND_ENABLED made this live: before the gate, wa-only rows
   * sent and left the queue.
   */
  // X25.7: the tenant's tracking consent, read once per tenant per run.
  const trackingConsent = new Map<string, boolean>();
  const consentFor = async (tenantId: string): Promise<boolean> => {
    const cached = trackingConsent.get(tenantId);
    if (cached !== undefined) return cached;
    const { data: t, error: tErr } = await db.from("tenants").select("tracking_enabled").eq("id", tenantId).single();
    if (tErr) throw new Error(`tracking consent read: ${tErr.message}`);
    const v = (t?.tracking_enabled as boolean | undefined) ?? true; // pre-0069 rows default on — the column is not null default true
    trackingConsent.set(tenantId, v);
    return v;
  };

  let attempted = 0;
  for (const row of due) {
    if (attempted >= limit) break;
    stats.scanned++;
    if (!row.approved_by) {
      // the gate is mandatory: an approved row without a named human never sends
      stats.errors.push(`${row.id}: approved without approved_by — refused`);
      continue;
    }
    // never double-send: provider id on record means the provider already took it
    const { data: fresh, error: freshErr } = await db
      .from("outreach_log")
      .select("sent_at, meta")
      .eq("id", row.id)
      .single();
    /*
     * THREE guarantees ride on this one read, and its error was discarded:
     *   1. the never-double-send check — this read IS that mechanism,
     *   2. the approved draft, without which the generic template goes out,
     *   3. the merge base, without which the update destroys `meta.draft`.
     * A transient failure made all three fail open at once, so the row would be
     * re-sent, with the wrong body, erasing the record of what was approved.
     */
    if (freshErr) {
      stats.errors.push(`${row.id}: pre-send read failed, refusing to send — ${freshErr.message}`);
      continue;
    }
    const freshMeta = (fresh?.meta as Record<string, unknown> | null) ?? {};
    if (fresh?.sent_at || freshMeta.provider_message_id || freshMeta.tracking_id) {
      stats.already_sent++;
      continue;
    }

    /*
     * H1 — claim the row BEFORE the provider call. The old flow sent first
     * and wrote the guard keys last: any transient failure in between (the
     * record's R2 write, the mark-sent update, a process death) left the row
     * 'approved' with no ids, and the next hourly run re-sent the mail — and
     * two overlapping workers (the cron GET and the POST route) both passed
     * the read-then-send guard. The claim is atomic: a contested row updates
     * 0 rows and is skipped. What the claim cannot close — the provider took
     * it and the worker died before its own DB write — is bounded by the
     * hourly stale-claim recovery above and named there.
     */
    const { data: claimed, error: claimErr } = await db
      .from("outreach_log")
      .update({ status: "sending", meta: { ...freshMeta, sending_at: new Date().toISOString() } })
      .eq("id", row.id)
      .eq("status", "approved")
      .is("sent_at", null)
      .select("id");
    if (claimErr) {
      stats.errors.push(`${row.id}: claim failed, refusing to send — ${claimErr.message}`);
      continue;
    }
    if (!claimed?.length) continue; // another worker owns this row now
    /** Back to 'approved' on every path that did not send — a claim must
     *  never wedge a row that has work left (the 1 h stale recovery is the
     *  backstop, not the mechanism). */
    const unclaim = async (why: string) => {
      const { error: unErr } = await db
        .from("outreach_log")
        .update({ status: "approved", meta: { ...freshMeta, sending_at: null, unclaimed_reason: why } })
        .eq("id", row.id)
        .eq("status", "sending");
      if (unErr) stats.errors.push(`${row.id}: UNCLAIM FAILED — the row sits in 'sending' until the stale recovery (${CLAIM_STALE_MS / 60000} min): ${unErr.message}`);
    };

    /*
     * X25.3: the proposal's ADDRESSEE first (0069 — propose accepted
     * contact_id forever and never stored it); the company fallback is RANKED
     * (X37.4): our own confirmed contact beats everything, pending is worth
     * one attempt, unresponsive is LAST and never auto-primary again — an
     * address that ignored two campaigns is a fallback, never "we have the
     * contact". wrong_contact rows are never picked.
     */
    const [{ data: contact }, { data: account }] = await Promise.all([
      row.contact_id
        ? db.from("contacts").select("id, company_id, channel_ids, reply_status").eq("id", row.contact_id).limit(1).maybeSingle()
        : db.from("contacts").select("id, company_id, channel_ids, reply_status").eq("company_id", row.counterparty_id).limit(50)
            .then((r) => ({ data: (rankContactsForOutreach((r.data ?? []) as { id: string; channel_ids?: never; reply_status: string | null }[])[0] ?? null) as { id: string; channel_ids?: never } | null, error: r.error })),
      // every active account, not the first one Postgres happens to return:
      // resolveTarget needs the one whose channel matches the target
      db.from("channel_accounts").select("provider_account_id, channel").eq("tenant_id", row.tenant_id).eq("status", "active"),
    ]);

    // X42.15(d) upstream prevention: a campaign_send stub gets its company
    // AT SEND TIME — real company-linked contacts, never bare stubs. A
    // contact that already has its company is untouched (is-null guard).
    if (contact && !(contact as { company_id?: string | null }).company_id && row.counterparty_id) {
      const { error: linkErr } = await db
        .from("contacts")
        .update({ company_id: row.counterparty_id })
        .eq("id", contact.id as string)
        .is("company_id", null);
      if (linkErr) stats.errors.push(`stub link ${contact.id}: ${linkErr.message}`);
      else stats.stubs_linked = (stats.stubs_linked ?? 0) + 1;
    }

    /*
     * X55.11 (the X55.3 channel defect, fixed here): a desk-queued draft
     * carries its channel in meta.channel. Honor it or refuse loudly — a
     * WhatsApp-queued draft must NEVER silently go out by email. Rows without
     * the key (every pre-X55.11 proposal) resolve channel-agnostically,
     * unchanged.
     */
    const queuedChannel = freshMeta.channel === "whatsapp" || freshMeta.channel === "email" ? freshMeta.channel : null;
    const resolved = queuedChannel
      ? resolveQueuedChannel(contact, account, queuedChannel)
      : { target: resolveTarget(contact, account), refusal: null };
    const target = resolved.target;
    if (!target) {
      // Distinguish the deliberate product gate from a missing contact record:
      // both used to increment one counter, which is what made the wedge above
      // undiagnosable from the audit log.
      const waOnly = !contact?.channel_ids?.email?.[0] && Boolean(contact?.channel_ids?.wa?.[0]);
      stats.skipped_no_target++;
      if (waOnly) stats.skipped_whatsapp_gated = (stats.skipped_whatsapp_gated ?? 0) + 1;
      if (resolved.refusal) {
        stats.channel_refusals = (stats.channel_refusals ?? 0) + 1;
        stats.errors.push(`${row.id}: channel refusal — ${resolved.refusal}`);
      }
      await unclaim(resolved.refusal ? `channel_refused: ${resolved.refusal.slice(0, 160)}` : "no_target");
      continue;
    }
    attempted++;

    // the send is what was PROPOSED — the stored draft, never a template.
    // X25.3: a human edit at approval rides meta.final_draft and is what goes
    // out; approved-body ≠ sent-body is the signal, preserved in the record.
    const draft = freshMeta.draft as { subject?: string; text?: string } | undefined;
    const finalDraft = freshMeta.final_draft as { subject?: string; text?: string } | undefined;
    const outgoing = finalDraft ?? draft;
    const subject = outgoing?.subject ?? `Open tonnage inquiry${row.imo ? ` — IMO ${row.imo}` : ""}`;
    const text = outgoing?.text ?? `Re: open tonnage inquiry${row.imo ? ` (IMO ${row.imo})` : ""}`;

    try {
      // X25.6/X25.7: opens tracked by default on negotiation mail, links off;
      // consent off = tracking_options omitted ENTIRELY.
      const posture: TrackingPosture | null =
        target.via === "email" && (await consentFor(row.tenant_id as string))
          ? { opens: true, links: false, label: row.id as string }
          : null;
      const ids = await sendViaUnipile(target, subject, text, posture);
      const now = new Date();
      const nowIso = now.toISOString();
      const cooldownUntil = new Date(now.getTime() + COOLDOWN_HOURS * 3600_000).toISOString();

      // X25.3 — the record BEFORE the state flip: body to R2 exactly like
      // inbound, one outbound messages row linked to the outreach row, both
      // bodies when the human edited. Idempotent per outreach row.
      const record = await recordOutboundMessage(db, {
        tenantId: row.tenant_id as string,
        outreachId: row.id as string,
        contactId: (contact?.id as string | undefined) ?? null,
        channel: target.via,
        proposed: { subject: draft?.subject, text: draft?.text ?? text },
        sent: { subject, text },
        providerIds: ids as unknown as Record<string, string>,
        generatedBy: draftGeneratedBy(draft),
        editedByHuman: freshMeta.edited_by_human === true,
        terminal: "sent",
        at: nowIso,
      });

      const { error: upErr } = await db
        .from("outreach_log")
        .update({
          status: "sent",
          sent_at: nowIso,
          cooldown_until: cooldownUntil,
          // MERGE, not replace: `meta.draft` (read above) is the proposal a
          // human approved. Overwriting the column with the send receipt
          // destroyed the evidence of what was actually approved.
          meta: {
            ...freshMeta,
            // X25.2.3 — store ALL the ids: mail receipts join on tracking_id,
            // chat receipts on message_id (provider_message_id stays the chat
            // key); provider_immutable_id is the only stable handle on Outlook.
            ...(ids.message_id ? { provider_message_id: ids.message_id } : {}),
            ...(ids.tracking_id ? { tracking_id: ids.tracking_id } : {}),
            ...(ids.provider_id ? { provider_id: ids.provider_id } : {}),
            ...(ids.provider_immutable_id ? { provider_immutable_id: ids.provider_immutable_id } : {}),
            tracked: posture != null,
            via: target.via,
            to: target.to,
            message_id: record.messageId,
          },
        })
        .eq("id", row.id)
        .eq("status", "sending"); // we own the claim — a contested row never reaches here
      if (upErr) throw new Error(`mark sent: ${upErr.message}`);
      stats.sent++;

      /*
       * X42.12(b) — WhatsApp is the desk's PRIMARY lane: an email to a
       * counterparty whose number is known carries a short WA shadow (the
       * email has the quotable terms; the WA is the nudge and the
       * relationship). X55.3 flipped the default ON — the shadow SENDS. With
       * the env override off it parks as DEFERRED — named, never silent —
       * and an email-only contact is counted as the harvesting gap it is.
       */
      if (target.via === "email") {
        try {
          const shadow = waShadowTarget(contact, account);
          if (shadow) {
            if (waOutboundEnabled()) {
              const shadowText = waShadowText(subject);
              const sIds = await sendViaUnipile(shadow, "", shadowText, null);
              await recordOutboundMessage(db, {
                tenantId: row.tenant_id as string,
                outreachId: row.id as string,
                contactId: (contact?.id as string | undefined) ?? null,
                channel: "whatsapp",
                proposed: { subject: "", text: shadowText },
                sent: { subject: "", text: shadowText },
                providerIds: sIds as unknown as Record<string, string>,
                generatedBy: { kind: "wa_shadow_template", version: "v1" },
                editedByHuman: false,
                terminal: "sent",
                at: new Date().toISOString(),
              });
              stats.wa_shadow_sent = (stats.wa_shadow_sent ?? 0) + 1;
            } else {
              stats.wa_shadow_deferred = (stats.wa_shadow_deferred ?? 0) + 1;
            }
          } else if (emailOnlyHarvestGap(contact)) {
            stats.harvest_gap = (stats.harvest_gap ?? 0) + 1;
          }
        } catch (e) {
          // a shadow failure never un-sends the email — named, counted
          stats.errors.push(`wa-shadow ${row.id}: ${(e as Error).message.slice(0, 120)}`);
        }
      }
    } catch (e) {
      await unclaim(`send_failed: ${(e as Error).message.slice(0, 120)}`);
      if (e instanceof SendNotConfigured) {
        stats.not_configured = true;
        break;
      }
      if (e instanceof ReconnectRequired) {
        // X33.2: the account needs a human reconnect — say so, and stop
        // hammering the stale id this run (the account webhook / a fresh
        // connect re-keys the row; then sends resume)
        stats.reconnect_required = (stats.reconnect_required ?? 0) + 1;
      }
      stats.errors.push(`${row.id}: ${(e as Error).message}`);
    }
  }

  await appendAuditLog(db, "worker:outreach-send", { batch_limit: limit, stats });
  return stats;
}
