import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { ingestEvent } from "@/lib/ingest/store";
import { normalizeUnipileEvent } from "@/lib/unipile";
import { unipileBase } from "@/lib/unipile-connect";

/**
 * Retrospective backfill on connect (SOW Phase 1 exit criterion):
 * "everything from this morning's reports — and the last year of them — in
 * one screen."
 *
 * Pages Unipile history per channel account and feeds EVERY event through the
 * same ingest path as the live webhook — same dedup registry, so a backfill
 * and a live delivery can never double-write, and a re-run is free.
 * Fail-closed without UNIPILE_API_KEY (documented requirement, not a bug).
 */

export class BackfillNotConfigured extends Error {
  constructor() {
    super("UNIPILE_API_KEY not configured — backfill cannot run (it is only needed for backfill/outreach, per HANDOFF)");
    this.name = "BackfillNotConfigured";
  }
}

export interface BackfillStats {
  account_id: string;
  pages: number;
  events_seen: number;
  ingested: number;
  duplicates: number;
  unassigned: number;
  errors: string[];
  reached_since: boolean;
}

const PAGE_SIZE = 100;

/**
 * Unipile splits its history APIs by account kind and this is NOT interchangeable:
 * mail accounts are served by GET /emails, chat accounts by GET /messages.
 * Querying a mail account through /messages returns HTTP 200 with an empty page —
 * a silent zero indistinguishable from "mailbox has no history". That is exactly
 * how the first MAP Chartering backfill reported success while ingesting nothing.
 * Endpoint verified against developer.unipile.com/docs/retrieving-emails.
 */
export type BackfillChannel = "email" | "whatsapp" | "telegram";
const historyPath = (channel: BackfillChannel) => (channel === "email" ? "emails" : "messages");

/** One page of history. Kept tiny and pure so tests can drive it with fixtures. */
export async function fetchHistoryPage(
  accountId: string,
  cursor: string | null,
  channel: BackfillChannel = "email",
): Promise<{ items: Record<string, unknown>[]; cursor: string | null }> {
  const apiKey = process.env.UNIPILE_API_KEY;
  if (!apiKey) throw new BackfillNotConfigured();
  // Same resolver as connect and send: Unipile issues a per-account DSN.
  const url = new URL(`${unipileBase()}/${historyPath(channel)}`);
  url.searchParams.set("account_id", accountId);
  url.searchParams.set("limit", String(PAGE_SIZE));
  if (cursor) url.searchParams.set("cursor", cursor);
  const res = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
    headers: { "x-api-key": apiKey, accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Unipile ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const payload = (await res.json()) as { items?: Record<string, unknown>[]; cursor?: string };
  return { items: payload.items ?? [], cursor: payload.cursor ?? null };
}

export async function runBackfill(
  accountId: string,
  opts: { sinceDays?: number; maxPages?: number } = {},
): Promise<BackfillStats> {
  const sinceDays = opts.sinceDays ?? 365;
  const maxPages = opts.maxPages ?? 50;
  const cutoff = Date.now() - sinceDays * 86400_000;
  const stats: BackfillStats = {
    account_id: accountId, pages: 0, events_seen: 0, ingested: 0, duplicates: 0, unassigned: 0, errors: [], reached_since: false,
  };

  // The account's own channel decides which Unipile history API to page.
  const db0 = supabaseAdmin();
  const { data: acct } = await db0
    .from("channel_accounts")
    .select("channel")
    .eq("provider_account_id", accountId)
    .maybeSingle();
  const channel = ((acct?.channel as BackfillChannel) ?? "email") as BackfillChannel;
  // Carry the channel on the synthetic event so detectChannel() agrees with the
  // account record instead of falling through to its "email" default.
  const eventType = channel === "email" ? "mail_received" : `${channel}_message_new`;

  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const { items, cursor: next } = await fetchHistoryPage(accountId, cursor, channel);
    stats.pages++;
    if (!items.length) break;
    let oldest = Infinity;
    for (const item of items) {
      stats.events_seen++;
      try {
        const normalized = normalizeUnipileEvent({ type: eventType, channel, account_id: accountId, message: item });
        const outcome = await ingestEvent(normalized);
        if (outcome.status === "ingested") stats.ingested++;
        else if (outcome.status === "duplicate") stats.duplicates++;
        else stats.unassigned++;
        const at = Date.parse(normalized.receivedAt);
        if (isFinite(at)) oldest = Math.min(oldest, at);
      } catch (e) {
        stats.errors.push(`event: ${(e as Error).message.slice(0, 200)}`);
      }
    }
    cursor = next;
    if (!cursor || oldest <= cutoff) {
      stats.reached_since = true;
      break;
    }
  }

  const db = supabaseAdmin();
  await appendAuditLog(db, "worker:backfill", { account_id: accountId, since_days: sinceDays, stats });
  return stats;
}
