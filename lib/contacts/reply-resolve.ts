import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { getRawObject } from "@/lib/r2";
import { extractText } from "@/lib/pipeline/extract";
import { judgeReply, applyVerdict, decayDecision, PENDING_DECAY_DAYS } from "@/lib/contacts/reply-status";

/**
 * X37.2/X37.5 — the reply-resolution worker. Event-shaped, not polling: every
 * inbound reply whose sender we have OUTBOUND to is judged at the next run,
 * and the decay pass demotes pending → unresponsive only when the thread does
 * NOT end on their message (the one hard rule — a counterparty who answered
 * and got silence from us is conversation_open, never punished for the desk's
 * own dropped turn). Nothing ever "checks" a contact by sending a probe.
 */

export interface ReplyResolveStats {
  tenant_id: string;
  replies_scanned: number;
  verdicts: Record<string, number>;
  chipped: number;
  tombstoned: number;
  referrals: number;
  channels_suppressed: number;
  conversation_open: number;
  decayed_unresponsive: number;
  model_calls: number;
  errors: string[];
}

const BATCH = 40;

export async function runReplyResolve(tenantId: string, dbOverride?: SupabaseClient): Promise<ReplyResolveStats> {
  const db = dbOverride ?? supabaseAdmin();
  const stats: ReplyResolveStats = {
    tenant_id: tenantId, replies_scanned: 0, verdicts: {}, chipped: 0, tombstoned: 0,
    referrals: 0, channels_suppressed: 0, conversation_open: 0, decayed_unresponsive: 0,
    model_calls: 0, errors: [],
  };
  const now = new Date().toISOString();

  // who have we written to: outreach sends (meta.to) — the trigger set (X37.2)
  const { data: sent, error: sErr } = await db
    .from("outreach_log")
    .select("id, imo, sent_at, meta")
    .eq("tenant_id", tenantId)
    .not("sent_at", "is", null)
    .order("sent_at", { ascending: false })
    .limit(500);
  if (sErr) throw new Error(`outbound scan: ${sErr.message}`);
  const outboundByAddress = new Map<string, { subject: string; text: string; vessel: string | null; at: string }>();
  const vesselNames = new Map<number, string>();
  for (const o of sent ?? []) {
    const meta = (o.meta ?? {}) as { to?: string; via?: string; draft?: { subject?: string; text?: string }; final_draft?: { subject?: string; text?: string } };
    if (!meta.to) continue;
    const draft = meta.final_draft ?? meta.draft ?? {};
    outboundByAddress.set(meta.to.trim().toLowerCase(), {
      subject: draft.subject ?? "", text: draft.text ?? "",
      vessel: null, at: o.sent_at as string,
    });
    if (typeof o.imo === "number") vesselNames.set(o.imo, "");
  }
  if (vesselNames.size) {
    const { data: vessels } = await db.from("vessels").select("imo, name").in("imo", [...vesselNames.keys()]);
    for (const v of vessels ?? []) if (v.name) vesselNames.set(v.imo as number, v.name as string);
  }
  for (const o of sent ?? []) {
    const meta = (o.meta ?? {}) as { to?: string };
    if (meta.to && typeof o.imo === "number") {
      const entry = outboundByAddress.get(meta.to.trim().toLowerCase());
      if (entry) entry.vessel = vesselNames.get(o.imo as number) ?? null;
    }
  }

  // contacts + their addresses (email lowercase / phones digits — the graph's
  // own normalization, or format divergence darkens the match)
  const { data: contacts, error: cErr } = await db
    .from("contacts")
    .select("id, company_id, reply_status, channel_ids, confirmation_evidence")
    .eq("tenant_id", tenantId)
    .limit(1000);
  if (cErr) throw new Error(`contacts scan: ${cErr.message}`);
  const contactByAddress = new Map<string, Record<string, unknown>>();
  for (const c of contacts ?? []) {
    const ids = (c.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[]; tg?: (string | { v: string })[] };
    for (const e of [...(ids.email ?? []), ...(ids.tg ?? [])]) {
      const v = (typeof e === "string" ? e : e.v).trim().toLowerCase();
      if (v) contactByAddress.set(v, c);
    }
    for (const e of ids.wa ?? []) {
      const v = (typeof e === "string" ? e : e.v).replace(/[^\d]/g, "");
      if (v.length >= 7) contactByAddress.set(v, c);
    }
  }

  // the watermark
  const { data: cur } = await db.from("mining_cursor").select("mined_before, replied_before").eq("tenant_id", tenantId).maybeSingle();
  const repliedBefore = (cur?.replied_before as string | undefined) ?? "1970-01-01T00:00:00.000Z";

  const { data: inbound, error: mErr } = await db
    .from("messages")
    .select("id, sender, channel, raw_ref, received_at, thread_ref")
    .eq("tenant_id", tenantId)
    .eq("direction", "inbound")
    .eq("is_own_origin", false)
    .gt("received_at", repliedBefore)
    .order("received_at", { ascending: true })
    .limit(BATCH);
  if (mErr) throw new Error(`reply scan: ${mErr.message}`);

  let newest: string | null = null;
  for (const m of inbound ?? []) {
    newest = m.received_at as string;
    const senderRaw = (m.sender as string | null) ?? "";
    const senderKey = m.channel === "email"
      ? senderRaw.trim().toLowerCase()
      : senderRaw.replace(/[^\d]/g, "");
    const contact = contactByAddress.get(senderKey);
    if (!contact) continue;
    // trigger: we wrote to THIS address (X37.2) — the outbound may be on any
    // of the contact's channels
    const outbound = outboundByAddress.get(senderKey) ??
      [...outboundByAddress.entries()].find(([addr]) => addr === senderKey)?.[1];
    if (!outbound) continue;
    // each reply judged once
    const evidence = (contact.confirmation_evidence ?? {}) as { message_ref?: string };
    if (evidence.message_ref === m.id) continue;

    stats.replies_scanned++;
    if (!m.raw_ref) { stats.errors.push(`${m.id}: no raw_ref`); continue; }
    let replyText: string;
    try {
      replyText = extractText(await getRawObject(m.raw_ref as string));
    } catch (e) {
      stats.errors.push(`${m.id}: raw read — ${(e as Error).message}`);
      continue;
    }
    try {
      stats.model_calls++;
      const judgment = await judgeReply({
        replyText,
        outboundText: `${outbound.subject}\n${outbound.text}`,
        vesselContext: outbound.vessel ?? "",
        tenantId,
      });
      stats.verdicts[judgment.verdict] = (stats.verdicts[judgment.verdict] ?? 0) + 1;
      const outcome = await applyVerdict(db, {
        tenantId,
        contact: contact as { id: string; company_id: string | null; reply_status: string | null; channel_ids: unknown },
        message: { id: m.id as string, sender: senderRaw, channel: m.channel as string, at: m.received_at as string },
        judgment,
      });
      if (outcome.action === "chipped") stats.chipped++;
      else if (outcome.action === "tombstoned") stats.tombstoned++;
      else if (outcome.action === "referred") stats.referrals++;
      else if (outcome.action === "channel_suppressed") stats.channels_suppressed++;
      else if (outcome.action === "conversation_open") stats.conversation_open++;
      if (outcome.action === "none" && judgment.verdict !== "noise") {
        stats.errors.push(`${m.id}: ${outcome.note}`);
      }
    } catch (e) {
      stats.errors.push(`${m.id}: verdict — ${(e as Error).message}`);
    }
  }

  // X37.5 — the decay pass: pending → unresponsive, never against a thread
  // that ends on THEIR message
  for (const c of contacts ?? []) {
    if ((c.reply_status as string | null) !== "pending") continue;
    const ids = (c.channel_ids ?? {}) as Record<string, (string | { v: string })[]>;
    const addresses = Object.values(ids).flat().map((e) => (typeof e === "string" ? e : e.v).trim().toLowerCase()).filter(Boolean);
    const lastOutbound = addresses
      .map((a) => outboundByAddress.get(a)?.at)
      .filter((x): x is string => !!x)
      .sort()
      .at(-1) ?? null;
    if (!lastOutbound) continue;
    // the thread's tail: any inbound from this contact AFTER the last outbound
    const digits = addresses.map((a) => a.replace(/[^\d]/g, ""));
    const theirLatest = (inbound ?? [])
      .filter((m) => {
        const key = m.channel === "email" ? String(m.sender ?? "").toLowerCase() : String(m.sender ?? "").replace(/[^\d]/g, "");
        return addresses.includes(key) || digits.includes(key);
      })
      .map((m) => m.received_at as string)
      .sort()
      .at(-1) ?? null;
    const decision = decayDecision({
      reply_status: "pending",
      lastOutboundAt: lastOutbound,
      threadEndsOnTheirMessage: theirLatest != null && theirLatest > lastOutbound,
      now,
    });
    if (decision.demote) {
      const { error } = await db.from("contacts").update({ reply_status: "unresponsive" }).eq("id", c.id);
      if (!error) stats.decayed_unresponsive++;
    } else if (decision.conversation_open) {
      await db.from("contacts").update({
        confirmation_evidence: { ...((c.confirmation_evidence ?? {}) as Record<string, unknown>), conversation_open: true },
      }).eq("id", c.id);
      stats.conversation_open++;
    }
  }

  if (newest) {
    await db.from("mining_cursor").upsert({
      tenant_id: tenantId,
      mined_before: (cur?.mined_before as string | undefined) ?? newest,
      replied_before: newest,
      updated_at: now,
    });
  }

  await appendAuditLog(db, "worker:reply-resolve", { tenant_id: tenantId, stats, decay_days: PENDING_DECAY_DAYS });
  return stats;
}

export async function runReplyResolveAll(limit: number, dbOverride?: SupabaseClient): Promise<ReplyResolveStats[]> {
  const db = dbOverride ?? supabaseAdmin();
  const { data, error } = await db.from("channel_accounts").select("tenant_id").limit(200);
  if (error) throw new Error(`tenant scan: ${error.message}`);
  const tenants = [...new Set((data ?? []).map((r) => r.tenant_id as string))].slice(0, Math.max(1, limit));
  const out: ReplyResolveStats[] = [];
  for (const t of tenants) {
    try {
      out.push(await runReplyResolve(t, db));
    } catch (e) {
      out.push({
        tenant_id: t, replies_scanned: 0, verdicts: {}, chipped: 0, tombstoned: 0,
        referrals: 0, channels_suppressed: 0, conversation_open: 0, decayed_unresponsive: 0,
        model_calls: 0, errors: [(e as Error).message],
      });
    }
  }
  return out;
}
