import type { SupabaseClient } from "@supabase/supabase-js";
import {
  receiptStrip, detectReply, followUpQueue, whyNotSent, channelMix, waveStaggerOpen,
  type CommsOutreach, type CommsMessage, type CommsReceipt,
} from "@/lib/comms/followup";
import { normalizeChannelIds } from "@/lib/contacts/channels";

/**
 * The /comms read model (X26), extracted from the route so tests EXECUTE the
 * assembly with an injected client — company → person → thread, the strips,
 * the queue, the deliverability lane. The caller's db decides the tenant
 * (the route passes the RLS-scoped client; the boundary is the policy, not
 * this code).
 */

export interface CommsModel {
  honesty: string;
  /** X52.1: non-null when the data carries sends from the window receipts
   *  never measured — the strip's emptiness there is history, disclosed. */
  receipts_disclosure: string | null;
  queue: Record<string, unknown>[];
  deliverability: Record<string, unknown>[];
  companies: Record<string, unknown>[];
}

export const COMMS_HONESTY =
  "Email opens describe only mail Navore composed; mail you send yourself is invisible to it. " +
  "Chat read/delivered describes everything sent from the connected account. " +
  "An open is a pixel fetch, not a human; no open is never evidence of no read. " +
  "Rows marked tracked:false are recorded, not tracked.";

/** X52.1: the receipt ledger's first row can only exist from the 2026-08-23
 *  fix forward (the webhook dropped every event on a tracking_id-only join;
 *  nothing is backfilled — receipts are append-only). Sends before it are
 *  unmeasured, and that absence is disclosed, never read as "not opened". */
export const RECEIPTS_MEASURED_FROM = "2026-08-23T00:00:00.000Z";

/** Bounty M4: PostgREST `.in()` rides the GET request line — 500 uuids is a
 *  19.5 KB URL and a 414 at the gateway, for exactly the largest tenants.
 *  Chunk at 200, mirroring lib/negotiation/relationship.ts. */
async function inChunks(
  ids: string[],
  run: (chunk: string[]) => PromiseLike<{ data: any[] | null; error: { message: string } | null }>,
): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await run(ids.slice(i, i + 200));
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
  }
  return out;
}

export async function assembleComms(db: SupabaseClient, now: string): Promise<CommsModel> {
  // 1. The outreach spine (every state — the folder shows what was never
  //    said and why, not just what went out)
  const { data: outreachRows, error: oErr } = await db
    .from("outreach_log")
    .select("id, counterparty_id, contact_id, imo, status, wave, created_at, approved_at, sent_at, cooldown_until, meta")
    .order("created_at", { ascending: false })
    .limit(500);
  if (oErr) throw new Error(oErr.message);
  const outreach = (outreachRows ?? []) as unknown as CommsOutreach[];

  const companyIds = [...new Set(outreach.map((o) => o.counterparty_id).filter((x): x is string => !!x))];

  // 2. Outbound messages (the record) + inbound replies (the only thing that
  //    ends a follow-up question — X25.5)
  const [{ data: outRows, error: mOutErr }, { data: inRows, error: mInErr }] = await Promise.all([
    db.from("messages")
      .select("id, direction, channel, thread_ref, contact_id, outreach_id, received_at, edited_by_human")
      .eq("direction", "outbound")
      .order("received_at", { ascending: false })
      .limit(1000),
    db.from("messages")
      .select("id, direction, channel, thread_ref, contact_id, outreach_id, received_at, edited_by_human")
      .eq("direction", "inbound")
      .order("received_at", { ascending: false })
      .limit(2000),
  ]);
  if (mOutErr) throw new Error(mOutErr.message);
  if (mInErr) throw new Error(mInErr.message);
  const outbound = (outRows ?? []) as unknown as CommsMessage[];
  const inbound = (inRows ?? []) as unknown as CommsMessage[];

  // 3. The receipts (append-only ledger of record — 0069)
  const { data: recRows, error: rErr } = await db
    .from("message_receipts")
    .select("message_id, outreach_id, kind, occurred_at")
    .order("occurred_at", { ascending: false })
    .limit(5000);
  if (rErr) throw new Error(rErr.message);
  const receipts = (recRows ?? []) as unknown as CommsReceipt[];

  // 4. Companies + their contacts (persons + the deliverability lane).
  //    Bounty M3: contacts are gathered by company AND by inbound contact id —
  //    an inbound-only counterparty is still someone the desk communicated
  //    with, and without their contact link their thread lands in "unfiled"
  //    while the DB says otherwise.
  const inboundContactIds = [...new Set(inbound.map((m) => m.contact_id).filter((x): x is string => !!x))];
  const CONTACT_COLS = "id, company_id, name, title, seniority, channel_ids, reply_status, confirmation_evidence";
  const contactsByCompany = await inChunks(companyIds, (chunk) =>
    db.from("contacts").select(CONTACT_COLS).in("company_id", chunk).limit(500));
  const haveContact = new Set(contactsByCompany.map((c) => c.id as string));
  const contactsById = await inChunks(
    inboundContactIds.filter((id) => !haveContact.has(id)),
    (chunk) => db.from("contacts").select(CONTACT_COLS).in("id", chunk).limit(500),
  );
  const contacts = [...contactsByCompany, ...contactsById];
  const allCompanyIds = [...new Set([
    ...companyIds,
    ...contacts.map((c) => c.company_id as string | undefined).filter((x): x is string => !!x),
  ])];
  const companies = await inChunks(allCompanyIds, (chunk) =>
    db.from("companies").select("id, name").in("id", chunk));

  // ── assembly ──
  const replies = new Map<string, string | null>();
  for (const o of outreach) replies.set(o.id, detectReply(o, inbound, outbound.filter((m) => m.outreach_id === o.id)));

  const receiptsFor = (o: CommsOutreach | null, msgs: CommsMessage[]): CommsReceipt[] => {
    const msgIds = new Set(msgs.map((m) => m.id));
    return receipts.filter((r) =>
      (o != null && r.outreach_id === o.id) || (r.message_id != null && msgIds.has(r.message_id)),
    );
  };

  const staggerOpen = waveStaggerOpen(outreach, now);

  const byCompany = new Map<string, {
    id: string; name: string;
    threads: Record<string, unknown>[];
    messages: CommsMessage[];
  }>();
  const companyName = new Map((companies ?? []).map((c) => [c.id as string, (c.name as string) ?? "—"]));

  const usedInbound = new Set<string>();
  for (const o of outreach) {
    const cid = o.counterparty_id ?? "unknown";
    if (!byCompany.has(cid)) byCompany.set(cid, { id: cid, name: companyName.get(cid) ?? "—", threads: [], messages: [] });
    const company = byCompany.get(cid)!;
    const threadMsgs = [
      ...outbound.filter((m) => m.outreach_id === o.id),
      ...inbound.filter((m) => o.contact_id && m.contact_id === o.contact_id),
    ].sort((a, b) => Date.parse(a.received_at) - Date.parse(b.received_at));
    company.messages.push(...threadMsgs);
    for (const m of threadMsgs) if (m.direction === "inbound") usedInbound.add(m.id);
    const threadReceipts = receiptsFor(o, threadMsgs);
    const repliedAt = replies.get(o.id) ?? null;
    // X37: the desk owes the next turn when the thread ENDS on their message
    // (the Kyra case — never "unresponsive", visibly OURS to answer)
    const tail = threadMsgs.at(-1);
    const conversationOpen = tail?.direction === "inbound" && threadMsgs.some((m) => m.direction === "outbound");
    company.threads.push({
      outreach_id: o.id,
      imo: o.imo,
      state: o.status,
      wave: o.wave ?? 1,
      why_not_sent: whyNotSent(o, staggerOpen, now),
      conversation_open: conversationOpen,
      tracked: o.meta?.tracked === true,
      last_touch: threadMsgs.map((m) => m.received_at).sort().at(-1) ?? o.created_at,
      receipts_rollup: {
        opens: threadReceipts.filter((r) => r.kind === "opened").length,
        clicks: threadReceipts.filter((r) => r.kind === "clicked").length,
        reads: threadReceipts.filter((r) => r.kind === "read").length,
        deliveries: threadReceipts.filter((r) => r.kind === "delivered").length,
      },
      messages: threadMsgs.map((m) => ({
        id: m.id, direction: m.direction, channel: m.channel, at: m.received_at,
        edited_by_human: m.edited_by_human === true,
        strip: m.direction === "outbound" ? receiptStrip(o, threadReceipts, repliedAt, m.channel, m.received_at) : null,
      })),
    });
  }

  // hand-sent outbound (no outreach) — the broker's own sends, recorded,
  // grouped by thread_ref, receipts where they exist (X25 acceptance #4)
  const handSent = outbound.filter((m) => !m.outreach_id);
  const handThreads = new Map<string, CommsMessage[]>();
  for (const m of handSent) {
    const key = m.thread_ref ?? `contact:${m.contact_id ?? m.id}`;
    handThreads.set(key, [...(handThreads.get(key) ?? []), m]);
  }
  for (const [key, msgs] of handThreads) {
    const threadReceipts = receiptsFor(null, msgs);
    const inboundHere = msgs[0]?.thread_ref ? inbound.filter((i) => i.thread_ref === msgs[0]!.thread_ref) : [];
    // hand-sent threads attach to no company we can prove — they land under
    // the contact's company when the contact names one, else "unfiled"
    const contact = (contacts ?? []).find((c) => c.id === msgs[0]?.contact_id);
    const cid = (contact?.company_id as string | undefined) ?? "unfiled";
    if (!byCompany.has(cid)) byCompany.set(cid, { id: cid, name: companyName.get(cid) ?? "unfiled (no company link)", threads: [], messages: [] });
    const company = byCompany.get(cid)!;
    company.messages.push(...msgs, ...inboundHere);
    for (const m of inboundHere) usedInbound.add(m.id);
    const handTail = [...msgs, ...inboundHere].sort((a, b) => Date.parse(a.received_at) - Date.parse(b.received_at)).at(-1);
    company.threads.push({
      outreach_id: null,
      thread_ref: key,
      state: "recorded",
      wave: null,
      why_not_sent: null,
      conversation_open: handTail?.direction === "inbound" && msgs.length > 0, // bounty #12: the hand-run conversations were invisible
      tracked: false, // hand-sent mail is INVISIBLE to tracking (X25.5) — stated, never implied
      last_touch: [...msgs, ...inboundHere].map((m) => m.received_at).sort().at(-1) ?? null,
      receipts_rollup: {
        opens: 0, clicks: 0,
        reads: threadReceipts.filter((r) => r.kind === "read").length,
        deliveries: threadReceipts.filter((r) => r.kind === "delivered").length,
      },
      messages: [...msgs, ...inboundHere]
        .sort((a, b) => Date.parse(a.received_at) - Date.parse(b.received_at))
        .map((m) => ({
          id: m.id, direction: m.direction, channel: m.channel, at: m.received_at,
          edited_by_human: false,
          strip: m.direction === "outbound" ? receiptStrip(null, threadReceipts, null, m.channel, m.received_at) : null,
        })),
    });
  }

  /*
   * Bounty M3 — correspondence threads. Inbound with no outreach home: an
   * inbound-only counterparty is still someone the desk communicated with
   * ("with whom we communicated" is the folder's stated purpose), and without
   * this pass the empty state said "nothing here yet" over a full inbox.
   */
  const corrByKey = new Map<string, CommsMessage[]>();
  for (const m of inbound) {
    if (usedInbound.has(m.id)) continue;
    const key = m.thread_ref ?? `contact:${m.contact_id ?? m.id}`;
    corrByKey.set(key, [...(corrByKey.get(key) ?? []), m]);
  }
  for (const [key, msgs] of corrByKey) {
    const contact = (contacts ?? []).find((c) => c.id === msgs[0]?.contact_id);
    const cid = (contact?.company_id as string | undefined) ?? "unfiled";
    if (!byCompany.has(cid)) byCompany.set(cid, { id: cid, name: companyName.get(cid) ?? "—", threads: [], messages: [] });
    const company = byCompany.get(cid)!;
    company.messages.push(...msgs);
    company.threads.push({
      outreach_id: null,
      thread_ref: key,
      state: "correspondence",
      wave: null,
      why_not_sent: null,
      // bounty #12: they wrote to US — the desk owes a reply whether or not an
      // outbound exists (a cold inbound is a conversation opened, not a record)
      conversation_open: msgs.slice().sort((a, b) => Date.parse(a.received_at) - Date.parse(b.received_at)).at(-1)?.direction === "inbound",
      tracked: false,
      last_touch: msgs.map((m) => m.received_at).sort().at(-1) ?? null,
      receipts_rollup: { opens: 0, clicks: 0, reads: 0, deliveries: 0 },
      messages: msgs
        .slice()
        .sort((a, b) => Date.parse(a.received_at) - Date.parse(b.received_at))
        .map((m) => ({
          id: m.id, direction: m.direction, channel: m.channel, at: m.received_at,
          edited_by_human: false, strip: null,
        })),
    });
  }

  // persons + the deliverability lane
  const personsByCompany = new Map<string, Record<string, unknown>[]>();
  const deliverability: Record<string, unknown>[] = [];
  for (const c of contacts ?? []) {
    const cid = (c.company_id as string | undefined) ?? "unknown";
    const ch = normalizeChannelIds(c.channel_ids as never);
    const dead: { channel: string; value: string; verified_at?: string; source?: string }[] = [];
    for (const kind of ["email", "wa", "tg"] as const) {
      for (const e of ch[kind] ?? []) {
        if (e.status === "undeliverable") {
          dead.push({ channel: kind, value: e.v, verified_at: e.verified_at, source: e.source });
          deliverability.push({
            contact_id: c.id, company_id: cid, name: c.name ?? "—",
            channel: kind, address: e.v, marked_at: e.verified_at ?? null, source: e.source ?? null,
          });
        }
      }
    }
    const list = personsByCompany.get(cid) ?? [];
    list.push({
      id: c.id, name: c.name ?? "—", title: c.title ?? null, seniority: c.seniority ?? null,
      // X37: the reply-derived chip, with the verdict's own evidence attached
      reply_status: (c.reply_status as string | null) ?? null,
      conversation_open: ((c.confirmation_evidence as { conversation_open?: boolean } | null)?.conversation_open) === true,
      channels: Object.fromEntries(Object.entries(ch).map(([k, v]) => [k, v.length])),
      dead_channels: dead,
      state: dead.length ? "has undeliverable addresses" : "ok",
    });
    personsByCompany.set(cid, list);
  }

  const companiesOut = [...byCompany.values()].map((c) => {
    // A message shared by several threads (the contact-fallback inbound lands
    // on every thread of that contact) must count ONCE at company level
    const companyMsgs = [...new Map(c.messages.map((m) => [m.id, m])).values()];
    return {
      id: c.id,
      name: c.name,
      last_touch: companyMsgs.map((m) => m.received_at).sort().at(-1) ?? null,
      channel_mix: channelMix(companyMsgs),
      persons: personsByCompany.get(c.id) ?? [],
      threads: c.threads.sort((a, b) => Date.parse(String(b.last_touch ?? 0)) - Date.parse(String(a.last_touch ?? 0))),
    };
  }).sort((a, b) => Date.parse(String(b.last_touch ?? 0)) - Date.parse(String(a.last_touch ?? 0)));

  // Bounty M1: the queue's opens come from the LEDGER (message_receipts rows),
  // not the jsonb rollup — X25.4 names the table the ledger of record, and a
  // queue reading the cache provably contradicts the thread rollups on the
  // same screen (the rollup write can fail after the ledger insert; the
  // seen-array caps at 50). The map and the threads share the 5000-receipt
  // window, so within it they agree by construction; when an outreach's
  // receipts fall ENTIRELY out of the window the map has no entry and the
  // rollup is the fallback (verify R3: the queue then over-counts vs the
  // thread — the benign direction, named, not claimed away).
  const opensByOutreach = new Map<string, number>();
  for (const r of receipts) {
    if (r.outreach_id && r.kind === "opened") {
      opensByOutreach.set(r.outreach_id, (opensByOutreach.get(r.outreach_id) ?? 0) + 1);
    }
  }
  const queue = followUpQueue(outreach, replies, now, opensByOutreach).map((q) => ({
    ...q,
    company: companyName.get(q.company_id ?? "") ?? "—",
    person: (contacts ?? []).find((c) => c.id === q.contact_id)?.name ?? null,
  }));

  // X52.1: receipts are append-only from the fix forward — the unmeasured
  // window is disclosed, not reconstructed.
  const receiptsDisclosure = outreach.some((o) => o.status === "sent" && o.sent_at != null && o.sent_at < RECEIPTS_MEASURED_FROM)
    ? `Delivery and open receipts were not recorded before ${RECEIPTS_MEASURED_FROM.slice(0, 10)} (X52.1): sends before that date show no receipt data, and its absence is not evidence of no read.`
    : null;

  return { honesty: COMMS_HONESTY, receipts_disclosure: receiptsDisclosure, queue, deliverability, companies: companiesOut };
}
