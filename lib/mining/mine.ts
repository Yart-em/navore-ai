import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { getRawObject } from "@/lib/r2";
import { normalizeUnipileEvent } from "@/lib/unipile";
import { extractText } from "@/lib/pipeline/extract";
import { chatJson, MODELS } from "@/lib/openrouter";
import { z } from "zod";
import {
  twoDayWindows, isBlacklistCandidate, spreadSample, domainKill, subjectKill, folderPrior,
  isReadableDocument, normalizeChannelId, type ChatMessage,
} from "@/lib/mining/cascade";
import { linkCompanylessContacts } from "@/lib/mining/company-link";
import { phoneType, canonicalChannelEntry, unionChannelEntries } from "@/lib/contacts/channels";
import { pool, mergeMetrics, type PoolMetrics } from "@/lib/concurrency";

/**
 * X34.1 — the historical-mining pass. Per tenant, from the cursor forward:
 * read each inbound message's raw once, then run the X28 cascade (email:
 * domain → subject → body) and the X27 two-day rule (chat). Stage kills are
 * counted WITH reasons; the model only ever sees what the cheap stages could
 * not judge; a sender the model clears is never suppressed — X27.3: when in
 * doubt, keep.
 *
 * What this does NOT do: attachments on chat are the vendor gap (X27.4 —
 * counted, surfaced, never silently skipped); attachment TEXT extraction is
 * the follow-up lane (stage 4 enumerates document attachments on the
 * surviving cohort — the counts are what the acceptance asks for).
 */

export interface MineStats {
  tenant_id: string;
  messages_scanned: number;
  senders_seen: number;
  chats_seen: number;
  stage_kills: { domain: number; subject: number; body: number; blacklist_confirmed: number };
  kill_reasons: Record<string, number>;
  survivors: number;
  kept_doubtful: number;
  unread_media: number;
  stage4_documents: number;
  vcards_written: number;
  /** X30.4.3: judged-maritime senders materialized as contacts (the book) */
  contacts_materialized: number;
  /** X42.10 second head: companyless contacts linked to a derived company,
   *  and provisional companies created (company materialization gap). */
  contacts_company_linked?: number;
  companies_created?: number;
  messages_marked: number;
  model_calls: number;
  /** R8: scan+judge latency and observed concurrency (X38 — measurable). */
  latency?: PoolMetrics;
  cursor_advanced_to: string | null;
  errors: string[];
}

const RAW_READ_CAP = 300;        // raws per tenant per run (one R2 GET each)
const SAMPLE_SIZE = 12;          // the counterparty judgment sample (spread, X27.2)
/** X38 R2: the lane's pools, NAMED and surfaced in /ops via the heartbeat. */
export const RAW_SCAN_POOL = 16;
export const JUDGE_POOL = 16;

const CounterpartyVerdict = z.object({
  maritime: z.boolean(),
  evidence: z.string(),           // the quote the decision stands on — X29 evidence is always quotable
});

export async function judgeCounterparty(
  channelLabel: string,
  sample: string[],
  tenantId: string,
): Promise<{ maritime: boolean; evidence: string }> {
  const raw = await chatJson<unknown>({
    model: MODELS.triage,
    system:
      "You judge whether a counterparty is maritime-freight related, from a SAMPLE of their messages " +
      `(${channelLabel}). Brokers type in fragments and mix family and fixtures in one thread — ` +
      "judge by INTENT over the whole sample, never by one line and never by vocabulary ratio alone: " +
      "a shipowner hunting a cargo is still a shipowner; a friend forwarding one market report is not " +
      "a broker. When the sample is genuinely ambiguous, answer maritime=true — a false keep costs one " +
      "classification, a false blacklist is unrecoverable. Quote the line that decided you.",
    user: sample.map((t, i) => `--- ${i + 1} ---\n${t.slice(0, 800)}`).join("\n"),
    jsonSchema: {
      name: "counterparty_verdict",
      schema: {
        type: "object",
        properties: {
          maritime: { type: "boolean" },
          evidence: { type: "string" },
        },
        required: ["maritime", "evidence"],
      },
    },
    fallbackModels: [MODELS.extractionFallback],
    reasoning: { effort: "low" },
    timeoutMs: 75_000,
    trace: { feature: "mining-cascade", tenantId },
  });
  return CounterpartyVerdict.parse(raw.data);
}

interface ScannedMessage {
  id: string;
  at: string;
  channel: string;
  thread_ref: string | null;
  sender: string | null;
  text: string;
  subject: string;
  folder: string | null;
  attachments: { name: string; mime: string }[];
  vcard: { display_name: string; phones: string[] } | null;
}

function scanRaw(raw: unknown, id: string, channel: string, threadRef: string | null, receivedAt: string): ScannedMessage {
  const normalized = normalizeUnipileEvent(raw as Record<string, unknown>);
  const e = raw as Record<string, unknown>;
  const msg = (e.message ?? e.data ?? e) as Record<string, unknown>;
  const atts = Array.isArray(msg.attachments) ? (msg.attachments as Record<string, unknown>[]) : [];
  const card = (msg.type === "contact_card" ? msg : msg.contact_card) as Record<string, unknown> | undefined;
  return {
    id, at: receivedAt, channel,
    thread_ref: threadRef ?? normalized.threadRef,
    sender: normalized.sender,
    text: extractText(raw).slice(0, 4000),
    subject: typeof msg.subject === "string" ? msg.subject : "",
    folder: (msg.folder ?? msg.folder_name ?? null) as string | null,
    attachments: atts.map((a) => ({
      name: String(a.filename ?? a.name ?? "attachment"),
      mime: String(a.mimetype ?? a.mime ?? ""),
    })),
    vcard: card
      ? {
          display_name: String(card.display_name ?? card.name ?? ""),
          phones: (Array.isArray(card.phones) ? card.phones : []).map((p) => String((p as Record<string, unknown>)?.number ?? p)),
        }
      : null,
  };
}

/** X27.5 — contact cards are a contact source: how brokers introduce each
 *  other. Small in volume, high in quality. */
/** Exported for the X30.4 tests — the survivor materialization is where the
 *  book was never written. */
export async function materializeSender(
  db: SupabaseClient,
  tenantId: string,
  sender: string,
  channel: string,
  existingChannels: Map<string, string>,
  suppressedChannels?: Set<string>,
): Promise<boolean> {
  // X30.4.3 — a judged-maritime SENDER is the book: materialize the contact
  // row, idempotent on the channel id. name is null at this stage (the
  // X24.2 title/name passes run later); source 'unipile' — the desk's own
  // traffic is the provenance. A SUPPRESSED channel never materializes.
  const key = channel === "email" ? sender.trim().toLowerCase() : sender.replace(/[^\d]/g, "");
  if (!key || (channel !== "email" && key.length < 7)) return false;
  if (suppressedChannels?.has(key) || suppressedChannels?.has(sender.trim().toLowerCase())) return false;
  if (existingChannels.has(key)) return false;
  const { data: created, error } = await db
    .from("contacts")
    .insert({
      tenant_id: tenantId,
      name: null,
      channel_ids: channel === "email"
        ? { email: [canonicalChannelEntry(sender.trim().toLowerCase(), "mining_survivor", { status: "unknown" })], wa: [], tg: [] }
        : { email: [], wa: [canonicalChannelEntry(sender, "mining_survivor", { type: phoneType(sender) })], tg: [] },
      sanctions_status: "unknown",
      source: "unipile",
      confirmed_by_user: false,
    })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") return false; // a concurrent run already holds the channel
    throw error;
  }
  existingChannels.set(key, created.id as string);
  return true;
}

async function writeVcard(
  db: SupabaseClient,
  tenantId: string,
  card: { display_name: string; phones: string[] },
  existing: Map<string, string>, // phone → contact_id
  ownWall?: import("@/lib/contacts/own-channels").OwnChannelWall,
): Promise<number> {
  let written = 0;
  for (const raw of card.phones) {
    const phone = raw.replace(/[^\d+]/g, "");
    if (phone.length < 7) continue;
    // X47.D.29: a desk-own number in a shared vCard never lands as counterparty
    if (ownWall && phone.replace(/[^\d]/g, "") && ownWall.digits.has(phone.replace(/[^\d]/g, ""))) continue;
    const key = phone.replace(/^\+/, "");
    let contactId = existing.get(key);
    if (!contactId) {
      const { data: row, error } = await db
        .from("contacts")
        .insert({ tenant_id: tenantId, name: card.display_name || null, source: "unipile", channel_ids: {} })
        .select("id")
        .single();
      if (error) continue; // a race with another writer is not a failure worth a run
      contactId = row.id as string;
      existing.set(key, contactId);
    }
    const { data: c } = await db.from("contacts").select("channel_ids").eq("id", contactId).single();
    // X48 species 4: the ONE union writer — dedup on the digits key, never a
    // second entry for a number the card already holds
    const u = unionChannelEntries((c?.channel_ids ?? {}) as never, {
      wa: [canonicalChannelEntry(phone, "contact_card", { type: phoneType(phone) })],
    });
    if (u.added === 0) continue;
    const { error: upErr } = await db
      .from("contacts")
      .update({ channel_ids: u.ids })
      .eq("id", contactId);
    if (!upErr) written++;
  }
  return written;
}

export async function suppress(
  db: SupabaseClient,
  tenantId: string,
  channelId: string,
  scope: "contact" | "domain",
  reason: string,
  evidenceRef: string,
): Promise<boolean> {
  const { error } = await db.from("contact_suppression").insert({
    tenant_id: tenantId,
    channel_id: normalizeChannelId(channelId),
    scope,
    reason,
    decided_by: "model",
    evidence_ref: evidenceRef.slice(0, 500),
  });
  if (error && error.code !== "23505") throw new Error(`suppression write: ${error.message}`);
  return !error;
}

export async function runMining(tenantId: string, dbOverride?: SupabaseClient): Promise<MineStats> {
  const db = dbOverride ?? supabaseAdmin();
  const stats: MineStats = {
    tenant_id: tenantId, messages_scanned: 0, senders_seen: 0, chats_seen: 0,
    stage_kills: { domain: 0, subject: 0, body: 0, blacklist_confirmed: 0 },
    kill_reasons: {}, survivors: 0, kept_doubtful: 0, unread_media: 0,
    stage4_documents: 0, vcards_written: 0, contacts_materialized: 0, messages_marked: 0, model_calls: 0,
    cursor_advanced_to: null, errors: [],
  };
  const kill = (reason: string) => { stats.kill_reasons[reason] = (stats.kill_reasons[reason] ?? 0) + 1; };

  // X42.10 — the intake is ARRIVAL-keyed with the lane's OWN marker. The old
  // gate (received_at > mined_before) made a backfilled corpus invisible:
  // true historical dates land BEHIND the watermark (16,194 folder messages
  // never mined). Now: mined_at IS NULL = "not yet seen" (exact, per-row),
  // arrival order (created_at) for "what have I not seen" — received_at
  // stays the fact/truth date (X42.1) for everything the cascade computes.
  // A failed raw read leaves mined_at NULL → retried next run, never
  // watermark-skipped forever (the bounty #3 class, closed structurally).
  const { data: rows, error } = await db
    .from("messages")
    .select("id, channel, thread_ref, sender, raw_ref, received_at, created_at")
    .eq("tenant_id", tenantId)
    .eq("direction", "inbound")
    .eq("is_own_origin", false)
    .is("mined_at", null)
    .order("created_at", { ascending: true })
    .limit(RAW_READ_CAP);
  if (error) throw new Error(`mining fetch: ${error.message}`);

  // scan: one raw read per message, POOLED 16-wide (X38 — a 300-raw scan
  // was ~20s serial; the wall-clock is the only cost that scales). vCards
  // are COLLECTED here and written serially after (their find-or-create
  // shares one map — a pool there races itself)
  const scanned: ScannedMessage[] = [];
  const vcards: { display_name: string; phones: string[] }[] = [];
  const existingPhones = new Map<string, string>();
  // X30.4.3: the survivor-materialization dedupe map covers BOTH channel
  // kinds — a judged-maritime sender who is already on the book is not
  // re-created, and one who is not lands exactly once. Suppressed channels
  // never materialize (bounty: a model-suppressed counterparty whose next
  // message carries freight vocabulary must not land on the book)
  const existingChannels = new Map<string, string>();
  const suppressedChannels = new Set<string>();
  {
    const { data: contacts } = await db.from("contacts").select("id, channel_ids").eq("tenant_id", tenantId).limit(10000);
    for (const c of contacts ?? []) {
      const ids = (c.channel_ids ?? {}) as { wa?: (string | { v: string })[]; email?: (string | { v: string })[] };
      for (const e of ids.wa ?? []) {
        const v = String(typeof e === "string" ? e : e.v).replace(/[^\d]/g, "");
        if (v) existingPhones.set(v, c.id as string);
        if (v) existingChannels.set(v, c.id as string);
      }
      for (const e of ids.email ?? []) {
        const v = String(typeof e === "string" ? e : e.v).trim().toLowerCase();
        if (v) existingChannels.set(v, c.id as string);
      }
    }
    const { data: suppressed } = await db.from("contact_suppression").select("channel_id").eq("tenant_id", tenantId).is("cleared_at", null).limit(2000);
    for (const s of suppressed ?? []) {
      // both forms ride: the raw string AND the digit key — a "+90 532 …" vs
      // "90532…" format difference between writers must not reopen the gate
      const raw = String(s.channel_id).trim().toLowerCase();
      suppressedChannels.add(raw);
      const digits = raw.replace(/[^\d]/g, "");
      if (digits.length >= 7) suppressedChannels.add(digits);
    }
    if ((contacts ?? []).length >= 10000) stats.errors.push("contacts past the 10000-row materialization scan — dedupe is partial beyond it, stated not silent");
  }

  const scannedList: (ScannedMessage | null)[] = new Array((rows ?? []).length).fill(null);
  // X42.10: every row whose raw was actually READ (or which has nothing to
  // read) is marked mined at the END of the run — the per-row mined_at is
  // the intake marker. A failed read stays NULL and is retried next run;
  // a crash mid-cascade marks nothing and retries the page (idempotent by
  // construction: suppression 23505, materialization deduped, mark is-null).
  const readIds: string[] = [];
  const scanPool = await pool(rows ?? [], RAW_SCAN_POOL, async (row, i) => {
    stats.messages_scanned++;
    if (!row.raw_ref) { readIds.push(row.id as string); return; }
    const raw = await getRawObject(row.raw_ref as string);
    readIds.push(row.id as string);
    const m = scanRaw(raw, row.id as string, row.channel as string, (row.thread_ref ?? null) as string | null, row.received_at as string);
    scannedList[i] = m;
    if (m.vcard && m.vcard.phones.length) vcards.push(m.vcard);
    if ((m.channel === "whatsapp" || m.channel === "telegram") && m.attachments.length) {
      // X27.4: every documented Unipile route to chat media 404s — a KNOWN,
      // LOGGED gap, surfaced as a counter, never silently skipped
      stats.unread_media += m.attachments.length;
    }
  });
  for (const r of scanPool.results) {
    if (r.status === "rejected") stats.errors.push(`raw read: ${(r.reason as Error).message}`);
  }
  for (const m of scannedList) if (m) scanned.push(m);
  {
    const { loadOwnChannelWall } = await import("@/lib/contacts/own-channels");
    const ownWall = await loadOwnChannelWall(db, tenantId);
    for (const card of vcards) {
      stats.vcards_written += await writeVcard(db, tenantId, card, existingPhones, ownWall);
    }
  }
  const scanMetrics = [scanPool.metrics];

  const markMined = async (ids: string[]) => {
    for (let i = 0; i < ids.length; i += 200) {
      // verify #8: count MATCHED rows (the .is-null guard makes re-runs
      // idempotent but the old counter read attempts, inflating the
      // heartbeat's "processed")
      // X42.10: the mining lane marks its OWN column. processed_at belongs
      // to the extract lane — sharing it made a mined message invisible to
      // extraction (the two lanes do different work on the same mail).
      const { data: marked, error: mErr } = await db
        .from("messages")
        .update({ mined_at: new Date().toISOString() })
        .in("id", ids.slice(i, i + 200))
        .is("mined_at", null)
        .select("id");
      if (mErr) stats.errors.push(`mark mined: ${mErr.message}`);
      else stats.messages_marked += (marked ?? []).length;
    }
  };

  // ── email: the four-stage cascade (attribute by SENDER — X28.4) ──
  const emailBySender = new Map<string, ScannedMessage[]>();
  for (const m of scanned) {
    if (m.channel !== "email" || !m.sender) continue;
    const key = normalizeChannelId(m.sender);
    emailBySender.set(key, [...(emailBySender.get(key) ?? []), m]);
  }
  stats.senders_seen = emailBySender.size;

  // X38 R5: the cascade fans out at EVERY stage — one sender = one item,
  // 16-wide; the cheap stages stay deterministic inside the item, the model
  // call is what pools
  const emailPool = await pool([...emailBySender.entries()], JUDGE_POOL, async ([sender, msgs]) => {
    // stage 1 — domain (X28.1 free-mail never dropped, inside domainKill)
    const d = domainKill(sender);
    if (d.kill) {
      stats.stage_kills.domain++;
      kill(d.reason);
      await suppress(db, tenantId, sender, "contact", `cascade stage 1 — ${d.reason}`, msgs[0]?.text ?? "");
      return;
    }
    // stage 2 — subject (per message; the sender lives)
    const subjectSurvivors = msgs.filter((m) => {
      const s = subjectKill(m.subject);
      if (s.kill) {
        stats.stage_kills.subject++;
        kill(s.reason);
        return false;
      }
      return true;
    });
    const stage2Dropped = msgs.filter((m) => !subjectSurvivors.includes(m));
    if (!subjectSurvivors.length) return;

    // stage 3 — body: the model judges what the cheap stages could not, over
    // a spread, vocabulary-ranked sample (X27.2: never the most recent N)
    const sample = spreadSample(
      subjectSurvivors.map((m) => ({
        at: m.at,
        text: `${m.subject}\n${m.text}`,
        scoreBoost: folderPrior(m.folder), // X28.2: folders rank, never kill
      })),
      SAMPLE_SIZE,
    ).map((m) => m.text);
    try {
      stats.model_calls++;
      const verdict = await judgeCounterparty("email", sample, tenantId);
      if (!verdict.maritime) {
        stats.stage_kills.body++;
        kill(`body judgment: ${verdict.evidence.slice(0, 80)}`);
        await suppress(db, tenantId, sender, "contact", `cascade stage 3 — not maritime (${verdict.evidence.slice(0, 200)})`, sample[0] ?? "");
        return;
      }
      stats.survivors++;
      // X30.4.3 — the surviving SENDER is the book: materialize the contact
      // (idempotent on the channel id), or the book never exists in SQL
      if (sender) {
        try {
          if (await materializeSender(db, tenantId, sender, "email", existingChannels, suppressedChannels)) stats.contacts_materialized++;
        } catch (e) {
          stats.errors.push(`materialize ${sender}: ${(e as Error).message}`);
        }
      }
      // stage 4 inherits (X28.3): document attachments on the surviving
      // cohort, enumerated — the text lane is the follow-up, the counts are
      // what X34.1 asks for
      for (const m of subjectSurvivors) {
        stats.stage4_documents += m.attachments.filter((a) => isReadableDocument(a.name, a.mime)).length;
      }
    } catch (e) {
      stats.errors.push(`${sender}: body judgment — ${(e as Error).message}`);
      stats.kept_doubtful++; // X27.3: when in doubt, KEEP
    }
  });
  scanMetrics.push(emailPool.metrics);

  // ── chat: the two-day rule (X27.1) ──
  const chatByThread = new Map<string, ScannedMessage[]>();
  for (const m of scanned) {
    if (m.channel === "email") continue;
    const key = m.thread_ref ?? `sender:${normalizeChannelId(m.sender ?? m.id)}`;
    chatByThread.set(key, [...(chatByThread.get(key) ?? []), m]);
  }
  stats.chats_seen = chatByThread.size;

  const chatPool = await pool([...chatByThread.entries()], JUDGE_POOL, async ([thread, msgs]) => {
    const windows = twoDayWindows(msgs.map((m): ChatMessage => ({ at: m.at, text: m.text, outbound: false })));
    if (!isBlacklistCandidate(windows)) {
      stats.survivors++;
      // X30.4.3 — the surviving chat counterparty is the book, materialized
      const cp = counterpartyOf(msgs) ?? msgs[0]?.sender ?? null;
      if (cp) {
        try {
          if (await materializeSender(db, tenantId, cp, msgs[0]?.channel ?? "whatsapp", existingChannels, suppressedChannels)) stats.contacts_materialized++;
        } catch (e) {
          stats.errors.push(`materialize ${cp}: ${(e as Error).message}`);
        }
      }
      return; // everything else is resolved (X27.1)
    }
    // a blacklist CANDIDATE, never a verdict — the model confirms over a
    // spread sample (X27.2), and doubt keeps (X27.3)
    const counterparty = counterpartyOf(msgs);
    if (!counterparty) return;
    const sample = spreadSample(msgs.map((m) => ({ at: m.at, text: m.text })), SAMPLE_SIZE).map((m) => m.text);
    try {
      stats.model_calls++;
      const verdict = await judgeCounterparty("chat", sample, tenantId);
      if (!verdict.maritime) {
        stats.stage_kills.blacklist_confirmed++;
        kill(`two-day rule: ${verdict.evidence.slice(0, 80)}`);
        await suppress(db, tenantId, counterparty, "contact", `X27.1 two-day rule — nothing freight-related across ${windows.length} window(s) (${verdict.evidence.slice(0, 200)})`, sample[0] ?? "");
      } else {
        stats.kept_doubtful++; // the model saw freight the vocabulary missed
        stats.survivors++;
        // X30.4.3 — the maritime-confirmed counterparty lands on the book
        try {
          if (await materializeSender(db, tenantId, counterparty, msgs[0]?.channel ?? "whatsapp", existingChannels, suppressedChannels)) stats.contacts_materialized++;
        } catch (e) {
          stats.errors.push(`materialize ${counterparty}: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      stats.errors.push(`${thread}: blacklist confirm — ${(e as Error).message}`);
      stats.kept_doubtful++;
    }
  });
  scanMetrics.push(chatPool.metrics);
  stats.latency = mergeMetrics(scanMetrics);

  // X42.10 second head: company materialization for mined senders —
  // counterparty-resolve walks COMPANIES; a companyless contact never
  // enters the candidate pool (copilot measured 811 email contacts
  // companyless → no_history 25/25 honestly). Bounded per run, idempotent,
  // continuous — the rotation then reaches them with history attached.
  const clStats = { scanned: 0, linked: 0, companies_created: 0, freemail_skipped: 0, errors: [] as string[] };
  try {
    await linkCompanylessContacts(db, tenantId, clStats);
    stats.contacts_company_linked = (stats.contacts_company_linked ?? 0) + clStats.linked;
    stats.companies_created = (stats.companies_created ?? 0) + clStats.companies_created;
  } catch (e) {
    stats.errors.push(`company-link: ${(e as Error).message}`);
  }
  for (const e of clStats.errors) stats.errors.push(`company-link: ${e}`);

  // X42.10: every read row is marked mined ONCE, here, after all cascade
  // work — killed, judged, and SURVIVING rows alike (survivors unmarked was
  // the old watermark's hidden job; with per-row intake they would rescan
  // forever). A failed read keeps mined_at NULL and is retried next run.
  await markMined(readIds);

  /*
   * X42.10: there is no intake watermark to advance anymore — mined_at is
   * the exact per-row marker (arrival-keyed scan, is-null claim). A failed
   * raw read keeps mined_at NULL and is retried next run; a read row is
   * marked exactly once. mining_cursor.mined_before is no longer read or
   * written by this lane (graph.ts and reply-resolve.ts only ever preserve
   * it). cursor_advanced_to stays as an observability stamp: the newest
   * ARRIVAL this run covered.
   */
  const newestArrival = rows?.length
    ? (rows.map((r) => (r as { created_at?: string }).created_at ?? "").sort().at(-1) ?? null)
    : null;
  if (newestArrival) stats.cursor_advanced_to = newestArrival;

  await appendAuditLog(db, "worker:mine-mailbox", { tenant_id: tenantId, stats });
  return stats;
}

/** The chat's counterparty: the most common inbound sender (1:1 chats) — the
 *  suppression row names a handle, never a thread. */
function counterpartyOf(msgs: ScannedMessage[]): string | null {
  const counts = new Map<string, number>();
  for (const m of msgs) {
    if (!m.sender) continue;
    const k = normalizeChannelId(m.sender);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** Every tenant with a connected account is mined — one cron, all desks. */
export async function runMiningAllTenants(limit: number, dbOverride?: SupabaseClient): Promise<MineStats[]> {
  const db = dbOverride ?? supabaseAdmin();
  // X42.25(a): only ACTIVE channel accounts, and the LONGEST-WAITING tenant
  // mines first (mining_cursor.updated_at asc; never-mined at the front).
  // Before this, an unordered first-200-rows scan mined a tenant with no
  // backlog on every run while another tenant's 8,747 rows starved — the
  // extract lane deadlocked behind it (measured 2026-08-07).
  const { data, error } = await db.from("channel_accounts").select("tenant_id").eq("status", "active").limit(1000);
  if (error) throw new Error(`tenant scan: ${error.message}`);
  const activeTenants = [...new Set((data ?? []).map((r) => r.tenant_id as string))];
  if (activeTenants.length === 0) return [];
  const { data: cursors, error: curErr } = await db.from("mining_cursor").select("tenant_id, updated_at").in("tenant_id", activeTenants).limit(1000);
  if (curErr) throw new Error(`mining cursor scan: ${curErr.message}`);
  const lastMined = new Map((cursors ?? []).map((c) => [c.tenant_id as string, Date.parse(c.updated_at as string)]));
  const tenants = activeTenants
    .sort((a, b) => (lastMined.get(a) ?? 0) - (lastMined.get(b) ?? 0))
    .slice(0, Math.max(1, limit));
  const out: MineStats[] = [];
  for (const t of tenants) {
    try {
      out.push(await runMining(t, db));
    } catch (e) {
      out.push({
        tenant_id: t, messages_scanned: 0, senders_seen: 0, chats_seen: 0,
        stage_kills: { domain: 0, subject: 0, body: 0, blacklist_confirmed: 0 },
        kill_reasons: {}, survivors: 0, kept_doubtful: 0, unread_media: 0,
        stage4_documents: 0, vcards_written: 0, contacts_materialized: 0, messages_marked: 0, model_calls: 0,
        cursor_advanced_to: null, errors: [(e as Error).message],
      });
    }
  }
  return out;
}
