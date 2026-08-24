/**
 * X42.29 — the email delta-sync: the STANDING live source. The webhook hears
 * inbox deliveries only, and this desk's Outlook rules file circulars into
 * folders AT DELIVERY — so the live pipeline never heard the desk's actual
 * commercial traffic (X42.28's experiment: ≥10 rule-filed mails, ZERO webhook
 * events). The sync is not a workaround for the webhook's broken shape; it is
 * the superior source on every axis (sender, thread_ref, folder RIGHT BY
 * CONSTRUCTION from /emails items), and the webhook demotes to a latency hint.
 *
 * Design principle (the spec's, derived not assumed): ingestEvent is already
 * idempotent (ingested_events dedup + R2 keys by event id), so the sync may
 * OVER-FETCH freely — correctness comes from dedup; cursors are only an
 * efficiency device. A lost cursor is safe (over-fetch + dedup), only slow.
 *
 * Verified vendor parameters (measured, X42.28/X42.29): `folder_id=<id>`
 * (`folder=` 422s); the flat listing EXCLUDES Spam (hence the tier below);
 * folder sets are cached 10 min.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { unipileBase } from "@/lib/unipile-connect";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { ingestEvent } from "@/lib/ingest/store";
import { normalizeUnipileEvent } from "@/lib/unipile";
import { maybeFireEmailHotPath } from "@/lib/ingest/hot-email";

/** Pages per folder per cycle — a named cap, logged when hit, never silent. */
export const SYNC_PAGE_CAP = 5;
/** High-water-mark slack — boundary items re-fetch (dedup absorbs them). */
export const SYNC_HWM_SLACK_MS = 5 * 60_000;
/** The flat listing + spam-role folder sweep EVERY cycle; the full folder
 *  list rotates every Nth cycle per account. */
export const SYNC_FULL_ROTATION_EVERY = 10;
/** Folder sets change rarely — one list call per 10 min per account. */
export const FOLDER_CACHE_MS = 10 * 60_000;
export const SYNC_PAGE_SIZE = 50;

export interface SyncStats {
  account_id: string;
  tenant_id: string;
  cycles: number;
  folders_swept: string[];
  pages: number;
  items_seen: number;
  ingested: number;
  duplicates: number;
  unassigned: number;
  /** X42.29(c): hot-path firings (active-thread live mail extracted now) */
  hot_fired: number;
  page_cap_hits: string[];
  errors: string[];
}

/**
 * X55.6 — mine-mailbox's hourly cron is DEAD; its residual duties (the
 * mined_at marker, suppression writes, contact materialization) ride this
 * cascade as an EVENT-FIRED step: a sync run that LANDED new mail fires the
 * mining pass for that tenant, a zero-ingest run fires nothing (the X42.35
 * fire-on-work doctrine). Pure decision, exported for the pin: the set of
 * tenants whose runs ingested at least one new message.
 */
export function miningTenantsAfterSync(runs: Pick<SyncStats, "tenant_id" | "ingested">[]): string[] {
  return [...new Set(runs.filter((r) => r.ingested > 0 && r.tenant_id).map((r) => r.tenant_id))];
}

interface Folder { id: string; name: string; role: string | null }

/** The fetch seam — tests inject; production hits Unipile. */
export type SyncApi = (path: string, params: Record<string, string>) => Promise<Record<string, unknown>>;

export function unipileApi(): SyncApi {
  const apiKey = process.env.UNIPILE_API_KEY;
  if (!apiKey) throw new Error("UNIPILE_API_KEY not configured");
  // The 953-cycle lesson (2026-08-10): UNIPILE_DSN already INCLUDES /api/v1
  // (the unipileBase convention, documented in unipile-connect.ts) — this
  // module's own join appended a second /api/v1 and 404'd EVERY call, so the
  // delta-sync never landed one message while heartbeating ok=true. One
  // canonical base builder; no local URL joins, ever again.
  const base = unipileBase();
  return async (path, params) => {
    const url = new URL(`${base}/${path.replace(/^\//, "")}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await fetch(url, { headers: { "x-api-key": apiKey, accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`Unipile ${path} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as Record<string, unknown>;
  };
}

function foldersOf(payload: Record<string, unknown>): Folder[] {
  const items = (payload.items ?? payload.folders ?? []) as Record<string, unknown>[];
  return items.map((f) => ({
    id: String(f.id ?? f.folder_id ?? ""),
    name: String(f.name ?? f.display_name ?? f.id ?? ""),
    role: (f.role as string | null) ?? null,
  })).filter((f) => f.id);
}

function itemId(item: Record<string, unknown>): string | null {
  const v = item.id ?? item.email_id ?? item.message_id;
  return v != null ? String(v) : null;
}
function itemDate(item: Record<string, unknown>): number | null {
  const v = item.date ?? item.received_at ?? item.timestamp;
  const t = typeof v === "number" ? (v > 1e12 ? v : v * 1000) : Date.parse(String(v ?? ""));
  return Number.isFinite(t) ? t : null;
}
function itemFolder(item: Record<string, unknown>): string | null {
  const folders = item.folders;
  if (Array.isArray(folders) && folders.length) return String(folders[0]);
  return (item.folder as string | undefined) ?? (item.folder_name as string | undefined) ?? null;
}

const SPAM_ROLE = /^(junk|spam|trash|deleted)/i;

/**
 * One account's delta-sync. Tiered: the flat listing + the spam-role folder
 * EVERY cycle; the full folder list every SYNC_FULL_ROTATION_EVERY-th cycle.
 * Per folder, page newest-first until (i) a known provider_event_id, (ii) an
 * item older than the high-water mark minus slack, or (iii) the page cap.
 */
export async function runEmailSync(
  accountId: string,
  opts: {
    db?: SupabaseClient;
    api?: SyncApi;
    now?: Date;
    /** the hot-path dispatch context — when absent, no hot fire (tests) */
    hotEnv?: { origin: string; secret: string } | null;
    /** stop sweeping new pages/folders after this point (the worker's budget) */
    deadlineMs?: number;
    /** forwarded to ingestEvent (the R2 seam in tests) */
    ingestDeps?: { putRaw?: () => Promise<string> } & Record<string, unknown>;
  } = {},
): Promise<SyncStats> {
  const db = opts.db ?? supabaseAdmin();
  // X-migration (Artem, 2026-08-11): v2 is env-gated PER ACCOUNT — the v2
  // adapter serves real per-folder listing (the rule-filed-mail fix); v1
  // remains the default until each account's day-one verification passes.
  const { v2Enabled, unipileApiV2 } = await import("@/lib/email/unipile-v2");
  const api = opts.api ?? (v2Enabled(accountId) ? unipileApiV2() : unipileApi());
  const now = opts.now ?? new Date();
  const deadline = opts.deadlineMs != null ? Date.now() + opts.deadlineMs : Infinity;

  const { data: acct, error: acctErr } = await db
    .from("channel_accounts")
    .select("tenant_id, provider_account_id, sync_state, status")
    .eq("provider_account_id", accountId)
    .maybeSingle();
  if (acctErr) throw new Error(`account read: ${acctErr.message}`);
  if (!acct) throw new Error(`no channel_account for ${accountId}`);
  if (acct.status !== "active") throw new Error(`account ${accountId} is ${acct.status} — only active accounts sync`);

  const state = (acct.sync_state ?? {}) as {
    folders?: Record<string, { date: string; id: string }>;
    flat?: { date: string; id: string };
    _folders_cache?: { at: string; folders: Folder[] };
    _cycle?: number;
  };
  const stats: SyncStats = {
    account_id: accountId, tenant_id: acct.tenant_id as string,
    cycles: (state._cycle ?? 0) + 1, folders_swept: [], pages: 0, items_seen: 0,
    ingested: 0, duplicates: 0, unassigned: 0, hot_fired: 0, page_cap_hits: [], errors: [],
  };

  // 1. folders (cached 10 min)
  let folders: Folder[] = [];
  const cache = state._folders_cache;
  if (cache && now.getTime() - Date.parse(cache.at) < FOLDER_CACHE_MS) {
    folders = cache.folders;
  } else {
    try {
      // probe-verified 2026-08-10: the endpoint is /folders — "email_folders"
      // never existed (invented in the X42.29 build, 404 on every cycle)
      folders = foldersOf(await api("folders", { account_id: accountId }));
      state._folders_cache = { at: now.toISOString(), folders };
    } catch (e) {
      stats.errors.push(`folder list: ${(e as Error).message.slice(0, 160)} — the flat listing still sweeps`);
    }
  }

  // 2. the sweep set: flat + spam-role every cycle; full rotation every Nth
  const fullRotation = stats.cycles % SYNC_FULL_ROTATION_EVERY === 0;
  const spamFolders = folders.filter((f) => f.role && SPAM_ROLE.test(f.role));
  const sweep: { folderId: string | null; label: string }[] = [{ folderId: null, label: "flat" }];
  for (const f of spamFolders) sweep.push({ folderId: f.id, label: f.name });
  if (fullRotation) {
    for (const f of folders) {
      if (!spamFolders.some((s) => s.id === f.id)) sweep.push({ folderId: f.id, label: f.name });
    }
  }

  const stateFolders = state.folders ?? {};
  // 3-4. per folder: page newest-first, hand each item to the SAME ingest path
  for (const target of sweep) {
    if (Date.now() >= deadline) { stats.errors.push("deadline — the remaining folders sweep next cycle (the cron is */1)"); break; }
    const hwmKey = target.folderId ?? "flat";
    const hwm = target.folderId == null ? state.flat : stateFolders[hwmKey];
    const hwmMs = hwm ? Date.parse(hwm.date) - SYNC_HWM_SLACK_MS : null;
    let cursor: string | null = null;
    let newest: { date: string; id: string } | null = null;
    let stop = false;
    for (let page = 0; page < SYNC_PAGE_CAP && !stop; page++) {
      if (Date.now() >= deadline) { stats.errors.push("deadline mid-folder — named"); break; }
      const params: Record<string, string> = { account_id: accountId, limit: String(SYNC_PAGE_SIZE) };
      if (target.folderId) params.folder_id = target.folderId; // `folder=` 422s — measured
      if (cursor) params.cursor = cursor;
      let payload: Record<string, unknown>;
      try {
        payload = await api("emails", params);
      } catch (e) {
        stats.errors.push(`${target.label}: ${(e as Error).message.slice(0, 160)}`);
        break;
      }
      stats.pages++;
      const items = (payload.items ?? []) as Record<string, unknown>[];
      if (!items.length) break;
      // stop-rule (i): a page's ids already in the ledger — one read per page
      const ids = items.map(itemId).filter((x): x is string => !!x);
      const { data: known } = ids.length
        ? await db.from("ingested_events").select("provider_event_id").eq("provider", "unipile").in("provider_event_id", ids).limit(SYNC_PAGE_SIZE)
        : { data: [] as never[] };
      const knownSet = new Set((known ?? []).map((r) => String((r as { provider_event_id: string }).provider_event_id)));

      for (const item of items) {
        stats.items_seen++;
        const id = itemId(item);
        const at = itemDate(item);
        if (id && knownSet.has(id)) { stop = true; break; } // (i) already in the ledger
        if (hwmMs != null && at != null && at < hwmMs) { stop = true; break; } // (ii) past the water mark
        try {
          const normalized = normalizeUnipileEvent({ type: "mail_received", channel: "email", account_id: accountId, message: item });
          const outcome = await ingestEvent(normalized, { folder: itemFolder(item) ?? target.label, deps: { db, ...(opts.ingestDeps ?? {}) } as never });
          if (outcome.status === "ingested") {
            stats.ingested++;
            // X42.29(c): the hot path lives HERE now — a synced live email on
            // an active thread extracts immediately, webhook or no webhook
            if (opts.hotEnv && outcome.direction === "inbound" && outcome.thread_ref && outcome.tenant_id) {
              const hot = await maybeFireEmailHotPath(db, opts.hotEnv, {
                tenant_id: outcome.tenant_id, thread_ref: outcome.thread_ref,
                channel: outcome.channel ?? "email", direction: outcome.direction,
              }).catch((e) => ({ fired: false, reason: (e as Error).message.slice(0, 100) }));
              if (hot.fired) stats.hot_fired++;
            }
          }
          else if (outcome.status === "duplicate") stats.duplicates++;
          else stats.unassigned++;
        } catch (e) {
          stats.errors.push(`item ${id ?? "?"}: ${(e as Error).message.slice(0, 160)}`);
        }
        if (at != null && id != null && (newest == null || at > Date.parse(newest.date))) {
          newest = { date: new Date(at).toISOString(), id };
        }
      }
      cursor = (payload.cursor as string | null) ?? null;
      if (!cursor) break;
    }
    if (!stop && stats.pages > 0 && cursor) {
      // the cap hit with more pages waiting — logged by name, never silent
      stats.page_cap_hits.push(target.label);
    }
    if (target.folderId) stats.folders_swept.push(target.label);
    // 5. the high-water mark (over-fetch-safe by design)
    if (newest) {
      if (target.folderId == null) state.flat = newest;
      else stateFolders[hwmKey] = newest;
    }
  }

  state.folders = stateFolders;
  state._cycle = stats.cycles;
  const { error: wErr } = await db.from("channel_accounts").update({ sync_state: state }).eq("provider_account_id", accountId);
  if (wErr) stats.errors.push(`sync_state write: ${wErr.message}`);
  return stats;
}
