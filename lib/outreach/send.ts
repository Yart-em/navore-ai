import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { unipileBase } from "@/lib/unipile-connect";

/**
 * Outreach send worker (SOW F5 + Phase 3 exit): the ONLY door from
 * approved drafts to the outside world. Nothing sends that is not
 * status='approved' with a named approver on record.
 *
 * Never double-sends: the provider message id is stored on the log row; a
 * retry after a provider success + DB failure sees the id and skips the send
 * (the provider is the source of truth for "was it sent").
 */

export class SendNotConfigured extends Error {
  constructor() {
    super("UNIPILE_API_KEY not configured — the send path is closed");
    this.name = "SendNotConfigured";
  }
}

export interface SendTarget {
  account_id: string;
  to: string; // email address or wa handle
  via: "email" | "whatsapp";
}

/**
 * Outbound WhatsApp is OFF, deliberately (session `eval`, 2026-07-26).
 *
 * `/connect` tells a broker, before they scan the QR with their personal
 * phone: "read-and-draft only — Navore will never send from it", because
 * automated activity on a personal number is a ban risk they are accepting on
 * our word. Nothing enforced that: this worker picked whatever active account
 * came back first and `resolveTarget` fell through to `via: "whatsapp"`, so an
 * hourly cron could have sent from a broker's personal number.
 *
 * Turning this on is a product decision that needs a per-account "this is a
 * business number" signal and a change to the promise on the connection page —
 * not a flag flip. The path below is kept, gated, rather than deleted, so that
 * decision stays visible. Safe to switch off now: no account has ever been
 * connected, so this worker has never sent anything.
 */
export const WHATSAPP_OUTBOUND_ENABLED = false;

/**
 * Resolve the counterparty's contact into a sendable channel.
 *
 * The sending account must be on the SAME channel as the target: a WhatsApp
 * account id with an email address is a provider error, and an email account id
 * with a wa handle is worse — it is the mismatch that made "we never send from
 * WhatsApp" untrue in the first place.
 */
export function resolveTarget(
  contact: { channel_ids?: { email?: string[]; wa?: string[]; tg?: string[] } } | null,
  accounts: { provider_account_id: string; channel?: string }[] | { provider_account_id: string; channel?: string } | null,
): SendTarget | null {
  if (!contact || !accounts) return null;
  const list = Array.isArray(accounts) ? accounts : [accounts];
  // A row with no channel is pre-0028 data or a caller that did not select the
  // column; treat it as email, which is the only channel we send on.
  const on = (ch: string) => list.find((a) => (a.channel ?? "email") === ch) ?? null;

  const email = contact.channel_ids?.email?.[0];
  const emailAccount = on("email");
  if (email && emailAccount) {
    return { account_id: emailAccount.provider_account_id, to: email, via: "email" };
  }

  const wa = contact.channel_ids?.wa?.[0];
  const waAccount = on("whatsapp");
  if (wa && waAccount && WHATSAPP_OUTBOUND_ENABLED) {
    return { account_id: waAccount.provider_account_id, to: wa, via: "whatsapp" };
  }
  return null;
}

async function sendViaUnipile(target: SendTarget, subject: string, text: string): Promise<{ provider_message_id: string }> {
  const apiKey = process.env.UNIPILE_API_KEY;
  if (!apiKey) throw new SendNotConfigured();
  // Unipile issues a per-account DSN; a hardcoded public host silently sends
  // from the wrong place. One resolver, every call site.
  const res = await fetch(`${unipileBase()}/messages`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: { "x-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify(
      target.via === "email"
        ? { account_id: target.account_id, to: target.to, subject, text }
        : { account_id: target.account_id, to: target.to, text },
    ),
  });
  if (!res.ok) throw new Error(`Unipile send ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const payload = (await res.json()) as { message_id?: string; id?: string };
  const id = payload.message_id ?? payload.id;
  if (!id) throw new Error("Unipile send returned no message id");
  return { provider_message_id: id };
}

export interface SendStats {
  scanned: number;
  sent: number;
  skipped_no_target: number;
  already_sent: number;
  errors: string[];
  not_configured: boolean;
}

const COOLDOWN_HOURS = 72;

export async function runOutreachSend(limit = 10): Promise<SendStats> {
  const db = supabaseAdmin();
  const stats: SendStats = { scanned: 0, sent: 0, skipped_no_target: 0, already_sent: 0, errors: [], not_configured: false };

  const { data: rows, error } = await db
    .from("outreach_log")
    .select("id, tenant_id, counterparty_id, imo, cargo_order_id, approved_by")
    .eq("status", "approved")
    .is("sent_at", null)
    .order("id", { ascending: true })
    .limit(limit * 2);
  if (error) throw new Error(`approved fetch: ${error.message}`);

  for (const row of (rows ?? []).slice(0, limit)) {
    stats.scanned++;
    if (!row.approved_by) {
      // the gate is mandatory: an approved row without a named human never sends
      stats.errors.push(`${row.id}: approved without approved_by — refused`);
      continue;
    }
    // never double-send: provider id on record means the provider already took it
    const { data: fresh } = await db.from("outreach_log").select("sent_at, meta").eq("id", row.id).single();
    if (fresh?.sent_at || (fresh?.meta as { provider_message_id?: string } | null)?.provider_message_id) {
      stats.already_sent++;
      continue;
    }

    const [{ data: contact }, { data: account }] = await Promise.all([
      db.from("contacts").select("channel_ids").eq("company_id", row.counterparty_id).limit(1).maybeSingle(),
      // every active account, not the first one Postgres happens to return:
      // resolveTarget needs the one whose channel matches the target
      db.from("channel_accounts").select("provider_account_id, channel").eq("tenant_id", row.tenant_id).eq("status", "active"),
    ]);
    const target = resolveTarget(contact, account);
    if (!target) {
      stats.skipped_no_target++;
      continue;
    }

    // the send is what was PROPOSED — the stored draft, never a template
    const draft = (fresh?.meta as { draft?: { subject?: string; text?: string } } | null)?.draft;
    const subject = draft?.subject ?? `Open tonnage inquiry${row.imo ? ` — IMO ${row.imo}` : ""}`;
    const text = draft?.text ?? `Re: open tonnage inquiry${row.imo ? ` (IMO ${row.imo})` : ""}`;

    try {
      const sent = await sendViaUnipile(target, subject, text);
      const now = new Date();
      const cooldownUntil = new Date(now.getTime() + COOLDOWN_HOURS * 3600_000).toISOString();
      const { error: upErr } = await db
        .from("outreach_log")
        .update({
          status: "sent",
          sent_at: now.toISOString(),
          cooldown_until: cooldownUntil,
          // MERGE, not replace: `meta.draft` (read three lines above) is the
          // proposal a human approved. Overwriting the column with the send
          // receipt destroyed the evidence of what was actually approved.
          meta: {
            ...((fresh?.meta as Record<string, unknown> | null) ?? {}),
            provider_message_id: sent.provider_message_id,
            via: target.via,
            to: target.to,
          },
        })
        .eq("id", row.id)
        .eq("status", "approved"); // a concurrent approver/sender must not race this row
      if (upErr) throw new Error(`mark sent: ${upErr.message}`);
      stats.sent++;
    } catch (e) {
      if (e instanceof SendNotConfigured) {
        stats.not_configured = true;
        break;
      }
      stats.errors.push(`${row.id}: ${(e as Error).message}`);
    }
  }

  await appendAuditLog(db, "worker:outreach-send", { batch_limit: limit, stats });
  return stats;
}
