/**
 * X42.12(a) — the write half of contact-channel harvesting. The LLM
 * collects signature phones (wa/tel) and same-domain desk emails per chunk;
 * processMessage dedups and queues them; this module merges them onto the
 * sender's contact SERIALLY (read-then-write per contact — the 16-wide
 * extraction pool must never race a jsonb merge).
 *
 * Dedup follows the NEW-7 lesson: phones compare by DIGITS (a "+90 532 …"
 * vs "90532…" format difference never double-writes a channel), emails by
 * their lowercase form. Provenance rides every entry: body_signature for
 * the LLM's signature harvest, reply_to_header for the deterministic header.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { phoneType } from "@/lib/contacts/channels";
import { loadOwnChannelWall, isOwnChannel, type OwnChannelWall } from "@/lib/contacts/own-channels";
import type { HarvestEntry } from "@/lib/pipeline/extract";

export interface ContactChannelRow { id: string; channel_ids: Record<string, unknown> }

/** Lazy per-tenant contact map: channel key (email-lower | digits ≥7) → contact row. */
export async function loadContactChannelMap(db: SupabaseClient, tenantId: string): Promise<Map<string, ContactChannelRow>> {
  const map = new Map<string, ContactChannelRow>();
  const { data, error } = await db
    .from("contacts")
    .select("id, channel_ids")
    .eq("tenant_id", tenantId)
    .order("id", { ascending: true })
    .limit(10000);
  if (error) throw new Error(`channel-map load: ${error.message}`);
  for (const c of data ?? []) {
    const ids = (c.channel_ids ?? {}) as { wa?: (string | { v: string })[]; email?: (string | { v: string })[] };
    for (const e of ids.email ?? []) {
      const v = String(typeof e === "string" ? e : e.v).trim().toLowerCase();
      if (v) map.set(v, { id: c.id as string, channel_ids: ids });
    }
    for (const e of ids.wa ?? []) {
      const d = String(typeof e === "string" ? e : e.v).replace(/[^\d]/g, "");
      if (d.length >= 7) map.set(d, { id: c.id as string, channel_ids: ids });
    }
  }
  return map;
}

/** Merge one page's queued entries onto their contacts. Returns channels written. */
export async function mergeHarvestedChannels(
  db: SupabaseClient,
  harvest: Map<string, Map<string, HarvestEntry>>,
  /** X47.D.29: dropped-own counter rides the caller's stats when given */
  counters?: { own_dropped?: number },
): Promise<number> {
  let written = 0;
  const walls = new Map<string, OwnChannelWall>(); // per-tenant, cached in-call
  for (const [contactId, entries] of harvest) {
    // re-read at write time — the map was built before the page processed
    const { data: c, error: rErr } = await db
      .from("contacts")
      .select("id, tenant_id, channel_ids")
      .eq("id", contactId)
      .maybeSingle();
    if (rErr) throw new Error(`harvest read ${contactId}: ${rErr.message}`);
    if (!c) continue;
    // X47.D.29 — THE OWN-CHANNEL WALL: a connected desk identity (quoted
    // reply chains carry the desk's own signature) never lands as a
    // counterparty channel. The TNS/Aleksey incident is the pin.
    const tenantId = String(c.tenant_id);
    let wall = walls.get(tenantId);
    if (!wall) { wall = await loadOwnChannelWall(db, tenantId); walls.set(tenantId, wall); }
    const ids = (c.channel_ids ?? {}) as { wa?: unknown[]; email?: unknown[]; tg?: unknown[] };
    const wa = [...(ids.wa ?? [])];
    const email = [...(ids.email ?? [])];
    const waDigits = new Set(wa.map((e) => String(typeof e === "string" ? e : (e as { v?: unknown }).v).replace(/[^\d]/g, "")));
    const emailKeys = new Set(email.map((e) => String(typeof e === "string" ? e : (e as { v?: unknown }).v).trim().toLowerCase()));
    let changed = false;
    for (const e of entries.values()) {
      if (isOwnChannel(wall, e.value)) {
        if (counters) counters.own_dropped = (counters.own_dropped ?? 0) + 1;
        continue;
      }
      if (e.kind === "email") {
        if (emailKeys.has(e.value)) continue;
        email.push({ v: e.value, source: e.source, ...(e.label ? { person: e.label } : {}) });
        emailKeys.add(e.value);
        changed = true;
        written++;
      } else {
        const d = e.value.replace(/[^\d]/g, "");
        if (waDigits.has(d)) continue;
        wa.push({
          v: e.value,
          type: phoneType(e.value),
          source: e.source,
          label: e.kind, // the SOW's channel label: wa | tel
          ...(e.label ? { person: e.label } : {}),
        });
        waDigits.add(d);
        changed = true;
        written++;
      }
    }
    if (changed) {
      const { error: uErr } = await db.from("contacts").update({ channel_ids: { ...ids, wa, email } }).eq("id", contactId);
      if (uErr) throw new Error(`harvest write ${contactId}: ${uErr.message}`);
    }
  }
  return written;
}
