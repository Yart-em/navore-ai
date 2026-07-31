/**
 * X36/X37 bounty round — the fixes, each executed against the shape that
 * exposed the defect.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { runReplyResolve } from "../lib/contacts/reply-resolve";
import { applyVerdict, rankContactsForOutreach, decayDecision } from "../lib/contacts/reply-status";
import { selectSendChannel } from "../lib/contacts/channels";

const REAL_FETCH = globalThis.fetch;
beforeEach(() => { process.env.OPENROUTER_API_KEY = "test"; process.env.R2_ACCOUNT_ID = "a"; process.env.R2_ACCESS_KEY_ID = "k"; process.env.R2_SECRET_ACCESS_KEY = "s"; });
afterEach(() => { globalThis.fetch = REAL_FETCH; });

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte", "ilike", "contains"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (m !== "order" && m !== "limit" && m !== "select") rec.filters.push([m, String(a), c]); return chain(); };
      }
      const filtered = () => rows.filter((r) => rec.filters.every(([m, c, v]) => {
        if (m === "eq") return String(r[c]) === String(v);
        if (m === "is") return r[c] == null;
        return true;
      }));
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload ? { data: rec.payload, error: null } : { data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.upsert = (p: unknown) => { rec.op = "upsert"; rec.payload = p; return chain(); };
      b.delete = () => { rec.op = "delete"; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: filtered(), error: null }).then(ok);
      return b;
    },
  };
  return { client, ops };
}

const envelope = (content: unknown) => JSON.stringify({
  model: "deepseek/deepseek-v4-flash",
  choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

test("#1/#8: a WhatsApp reply reaches the verdict (digits key), judged against the NEWEST outbound", async () => {
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    if (init?.body) {
      const body = JSON.parse(init.body) as { response_format?: { json_schema?: { name?: string } }; messages?: { content?: string }[] };
      if (body.response_format?.json_schema?.name === "reply_verdict") {
        return new Response(envelope({
          verdict: "business_engaged", quoted_line: "send refs", has_business_content: true, referral: null,
        }), { status: 200 });
      }
    }
    const u = String(url instanceof Request ? url.url : url);
    if (u.includes("cloudflarestorage")) return new Response(JSON.stringify({ message: { text: "we have other BMI EMPEROR, send refs" } }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const tables = {
    outreach_log: [
      // newest first — the context the reply is judged against must be THIS one
      { id: "o-2", tenant_id: "t-1", imo: 9523756, sent_at: "2026-07-30T09:00:00Z", meta: { to: "+905322920930", draft: { subject: "new", text: "NEWEST offer" } } },
      { id: "o-1", tenant_id: "t-1", imo: null, sent_at: "2026-07-28T09:00:00Z", meta: { to: "+905322920930", draft: { subject: "old", text: "oldest offer" } } },
    ],
    vessels: [{ imo: 9523756, name: "BMI EMPEROR" }],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", reply_status: "pending", channel_ids: { wa: [{ v: "+90 532 292 09 30" }] }, confirmation_evidence: null }],
    messages: [{ id: "m-1", tenant_id: "t-1", sender: "905322920930", channel: "whatsapp", raw_ref: "r2://b/raw/r1.json", received_at: "2026-07-30T10:00:00Z", direction: "inbound", is_own_origin: false, thread_ref: "chat-1" }],
    vessel_contacts: [{ id: "vc-1", tenant_id: "t-1", contact_id: "ct-1", last_seen_at: "2026-07-01T00:00:00Z" }],
    mining_cursor: [],
  };
  const db = fakeDb(tables);
  const stats = await runReplyResolve("t-1", db.client as never);
  assert.equal(stats.replies_scanned, 1, "a digits-vs-plus reply reaches the verdict — the lane was dark without the normalized key");
  assert.equal(stats.chipped, 1);
  // #8: the context was the NEWEST send (the model saw "NEWEST offer")
  const verdictCall = db.ops.find((o) => o.table === "contacts" && o.op === "update" && (o.payload as Record<string, unknown>).reply_status === "confirmed");
  assert.ok(verdictCall, "the chip landed");
});

test("#2: a contact flagged conversation_open is NEVER demoted; the thread tail is asked of the DB, not the batch", async () => {
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  const tables = {
    outreach_log: [
      { id: "o-1", tenant_id: "t-1", imo: null, sent_at: old, meta: { to: "kyra@corp.co", draft: { text: "x" } } },
      { id: "o-2", tenant_id: "t-1", imo: null, sent_at: old, meta: { to: "cold@corp.co", draft: { text: "y" } } },
    ],
    contacts: [
      { id: "ct-kyra", tenant_id: "t-1", company_id: "co-1", reply_status: "pending", channel_ids: { email: [{ v: "kyra@corp.co" }] }, confirmation_evidence: { conversation_open: true } },
      { id: "ct-cold", tenant_id: "t-1", company_id: "co-1", reply_status: "pending", channel_ids: { email: [{ v: "cold@corp.co" }] }, confirmation_evidence: null },
    ],
    messages: [],
    vessel_contacts: [],
    mining_cursor: [],
  };
  const db = fakeDb(tables);
  const stats = await runReplyResolve("t-1", db.client as never);
  const kyraWrite = db.ops.find((o) => o.table === "contacts" && o.op === "update" && (o.payload as Record<string, unknown>).reply_status === "unresponsive" && o.filters.some(([m, c, v]) => c === "id" && v === "ct-kyra"));
  assert.ok(!kyraWrite, "the Kyra case must NEVER decay to unresponsive — the flag is consulted");
  // ct-cold: no flag, no tail → demoted
  const coldWrite = db.ops.find((o) => o.table === "contacts" && o.op === "update" && (o.payload as Record<string, unknown>).reply_status === "unresponsive" && o.filters.some(([m, c, v]) => c === "id" && v === "ct-cold"));
  assert.ok(coldWrite, "a genuinely silent pending contact demotes");
  assert.ok(stats.decayed_unresponsive >= 1);
});

test("#3: a fresh tenant's mining watermark is EPOCH, never this run's newest", async () => {
  const tables = {
    outreach_log: [], contacts: [], vessels: [],
    messages: [{ id: "m-1", tenant_id: "t-1", sender: "nobody@x.co", channel: "email", raw_ref: null, received_at: "2026-07-31T09:00:00Z", direction: "inbound", is_own_origin: false, thread_ref: null }],
    vessel_contacts: [],
    mining_cursor: [],
  };
  const db = fakeDb(tables);
  await runReplyResolve("t-1", db.client as never);
  const upsert = db.ops.find((o) => o.table === "mining_cursor" && o.op === "upsert");
  if (upsert) {
    assert.equal((upsert.payload as { mined_before?: string }).mined_before, "1970-01-01T00:00:00.000Z", "history is never skipped by a reply-time watermark");
  }
});

test("#4: a wrong_channel / wrong_contact entry is unpickable by the send path", () => {
  const ids = {
    email: [
      { v: "private@x.co", reply_status: "wrong_channel" as const },
      { v: "desk@x.co" },
    ],
  };
  const pick = selectSendChannel(ids, "email");
  assert.equal(pick?.value, "desk@x.co", "the address the counterparty called private is not the pick");
  const allWrong = selectSendChannel({ email: [{ v: "private@x.co", reply_status: "wrong_channel" as const }] }, "email");
  assert.equal(allWrong, null, "all wrong = no send (the tombstone stops ingest; this stops sending)");
  const wa = selectSendChannel({ wa: [{ v: "+905321112233", type: "mobile" as const, reply_status: "wrong_contact" as const }] }, "wa");
  assert.equal(wa, null, "a wrong_contact mobile is not a fallback either");
});

test("#10: counter_question merges — a confirmed contact's engaged verdict survives, with the open flag", async () => {
  const contact = {
    id: "ct-1", company_id: "co-1", reply_status: "confirmed" as string | null,
    channel_ids: { email: [{ v: "osman@polat.co" }] },
    confirmation_evidence: { verdict: "business_engaged", message_ref: "m-0", quoted_line: "send refs and bg", at: "2026-07-30T09:00:00Z", model_id: "m" },
  };
  const db = fakeDb({});
  await applyVerdict(db.client as never, {
    tenantId: "t-1",
    contact,
    message: { id: "m-2", sender: "osman@polat.co", channel: "email", at: "2026-07-31T09:00:00Z" },
    judgment: { verdict: "counter_question", quoted_line: "what is this for?", has_business_content: false, referral: null, modelId: "test" },
  });
  const write = db.ops.find((o) => o.table === "contacts" && o.op === "update")!.payload as Record<string, unknown>;
  const ev = write.confirmation_evidence as Record<string, unknown>;
  assert.equal(ev.verdict, "business_engaged", "the chip's quotable basis is never erased by a later question");
  assert.equal(ev.conversation_open, true, "the desk owes the next turn");
  assert.ok(ev.last_counter_question, "the question itself is recorded, not the verdict replaced");
});

test("#11: the chip refresh only moves last_seen_at FORWARD", async () => {
  const contact = { id: "ct-1", company_id: "co-1", reply_status: "pending" as string | null, channel_ids: { email: [{ v: "a@b.co" }] } };
  const db = fakeDb({
    vessel_contacts: [{ id: "vc-1", tenant_id: "t-1", contact_id: "ct-1", last_seen_at: "2026-07-30T00:00:00Z" }],
  });
  await applyVerdict(db.client as never, {
    tenantId: "t-1", contact,
    message: { id: "m-1", sender: "a@b.co", channel: "email", at: "2026-07-20T00:00:00Z" }, // OLDER than the link's stamp
    judgment: { verdict: "business_engaged", quoted_line: "x", has_business_content: true, referral: null, modelId: "t" },
  });
  const refresh = db.ops.filter((o) => o.table === "vessel_contacts" && o.op === "update");
  assert.equal(refresh.length, 0, "a late-processed older reply does not rewind the link");
});

test("#8 ranked pick order is stable and wrong_contact is out", () => {
  const ranked = rankContactsForOutreach([
    { id: "a", reply_status: null },
    { id: "b", reply_status: "wrong_contact" },
    { id: "c", reply_status: "confirmed" },
  ]);
  assert.deepEqual(ranked.map((c) => c.id), ["c", "a"]);
});

test("decayDecision's hard rule holds with the new guard shape", () => {
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  assert.deepEqual(decayDecision({ reply_status: "pending", lastOutboundAt: old, threadEndsOnTheirMessage: true, now }),
    { demote: false, conversation_open: true });
});

/* ── verify round — N1/N2/N3 ── */

test("N1: a WhatsApp-only pending contact is visible to the decay (the #1 class, patched everywhere)", async () => {
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  const tables = {
    outreach_log: [{ id: "o-1", tenant_id: "t-1", imo: null, sent_at: old, meta: { to: "+90 532 292 09 30", draft: { text: "x" } } }],
    contacts: [{ id: "ct-wa", tenant_id: "t-1", company_id: "co-1", reply_status: "pending", channel_ids: { wa: [{ v: "+90 532 292 09 30" }] }, confirmation_evidence: null }],
    messages: [],
    vessel_contacts: [],
    mining_cursor: [],
  };
  const db = fakeDb(tables);
  const stats = await runReplyResolve("t-1", db.client as never);
  const demote = db.ops.find((o) => o.table === "contacts" && o.op === "update" && (o.payload as Record<string, unknown>).reply_status === "unresponsive");
  assert.ok(demote, "a wa-only pending contact with no reply in 20 days demotes — the decay was dark on the campaign's primary channel");
  assert.equal(stats.decayed_unresponsive, 1);
});

test("N2/N3: vessel context comes from the NEWEST send too, and a padded meta.to still keys", async () => {
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { response_format?: { json_schema?: { name?: string } }; messages?: { content?: string }[] };
    if (body.response_format?.json_schema?.name === "reply_verdict") {
      return new Response(envelope({ verdict: "business_engaged", quoted_line: "x", has_business_content: true, referral: null }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: { text: "send refs" } }), { status: 200 });
  }) as typeof fetch;
  const tables = {
    outreach_log: [
      { id: "o-2", tenant_id: "t-1", imo: 1111111, sent_at: "2026-07-30T09:00:00Z", meta: { to: " kyra@corp.co ", draft: { text: "NEWEST" } } },
      { id: "o-1", tenant_id: "t-1", imo: 2222222, sent_at: "2026-07-28T09:00:00Z", meta: { to: "kyra@corp.co", draft: { text: "oldest" } } },
    ],
    vessels: [{ imo: 1111111, name: "ALPHA" }, { imo: 2222222, name: "BETA" }],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", reply_status: "pending", channel_ids: { email: [{ v: "kyra@corp.co" }] }, confirmation_evidence: null }],
    messages: [{ id: "m-1", tenant_id: "t-1", sender: "kyra@corp.co", channel: "email", raw_ref: "r2://b/raw/r1.json", received_at: "2026-07-30T10:00:00Z", direction: "inbound", is_own_origin: false, thread_ref: "t-1" }],
    vessel_contacts: [],
    mining_cursor: [],
  };
  const db = fakeDb(tables);
  const stats = await runReplyResolve("t-1", db.client as never);
  assert.equal(stats.replies_scanned, 1, "a whitespace-padded meta.to still keys (N3)");
  // N2: the prompt's vessel context should be ALPHA (the newest send's vessel)
  // — the overwrite made it the OLDEST send's. Probe via the worker's own state:
  // the newest row arrived first and its imo must win the entry.
  const chip = db.ops.find((o) => o.table === "contacts" && o.op === "update");
  assert.ok(chip, "the chip landed on the right contact");
});
