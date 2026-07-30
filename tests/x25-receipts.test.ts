/**
 * X25 — the outbound record & delivery receipts.
 *
 * The SOW's own words: until X25.2's three defects landed, "'we have tracking
 * wired' is true of the endpoint and false of the system." So these tests
 * EXECUTE the send-request decision (endpoint, tracking_options, join ids),
 * the receipt handler (ledger idempotency, the two join keys, the hand-sent
 * case, the bounce loop), and the record (R2 + messages, both bodies).
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { buildSendRequest, sendViaUnipile, SendNotConfigured } from "../lib/outreach/send";
import { recordOutboundMessage } from "../lib/outreach/record";
import { parseReceipt, applyTracking } from "../lib/unipile-events";
import { markUndeliverable, selectSendChannel } from "../lib/contacts/channels";
import { handleTracking } from "../lib/unipile-tracking";
import { fakeSupabase } from "./fake-supabase";

const REAL_FETCH = globalThis.fetch;
const ENV_KEYS = ["UNIPILE_API_KEY", "UNIPILE_DSN", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "INGEST_WEBHOOK_SECRET"] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  globalThis.fetch = REAL_FETCH;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/* ── X25.2 — the send-request decision, executed ─────────────────────────── */

test("X25.2.1/X25.2.2: email goes to /emails with tracking_options; chat stays on /messages; consent-off omits tracking ENTIRELY", () => {
  const emailTarget = { account_id: "acc-1", to: "ops@owner.com", via: "email" as const };
  const tracked = buildSendRequest(emailTarget, "Firm interest", "MV ALPHA …", { opens: true, links: false, label: "outreach-42" });
  assert.equal(tracked.path, "/emails", "email on the chat controller was defect 1 — no pixel can ever be injected there");
  assert.deepEqual(tracked.body.to, [{ identifier: "ops@owner.com" }], "the email controller takes an attendee array, not a bare string");
  assert.equal(tracked.body.subject, "Firm interest");
  assert.equal(tracked.body.body, "MV ALPHA …");
  assert.deepEqual(
    tracked.body.tracking_options,
    { opens: true, links: false, label: "outreach-42" },
    "defect 2: opens/links are opt-in per message; label is the correlation handle the webhook echoes (X25.6: links OFF on negotiation mail)",
  );

  const untracked = buildSendRequest(emailTarget, "s", "t", null);
  assert.ok(!("tracking_options" in untracked.body), "X25.7: consent off = tracking_options omitted, never {opens:false}");

  const chat = buildSendRequest({ account_id: "wa-1", to: "+905321112233", via: "whatsapp" }, "ignored", "hello", null);
  assert.equal(chat.path, "/messages");
  assert.equal(chat.body.to, "+905321112233", "the chat controller takes a bare string");
  assert.ok(!("subject" in chat.body) && !("tracking_options" in chat.body));
});

test("X25.2.3: an email send returns tracking_id/provider_id/provider_immutable_id — never the chat key; a response with none throws NAMING the keys", async () => {
  process.env.UNIPILE_API_KEY = "k";
  process.env.UNIPILE_DSN = "https://dsn.test/api/v1";

  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ object: "EmailSent", tracking_id: "trk-1", provider_id: "prv-1", provider_immutable_id: "imm-1" }), { status: 200 });
  }) as typeof fetch;
  const ids = await sendViaUnipile({ account_id: "a", to: "x@y.z", via: "email" }, "s", "t", { opens: true, links: false, label: "L" });
  assert.deepEqual(ids, { tracking_id: "trk-1", provider_id: "prv-1", provider_immutable_id: "imm-1" });
  assert.equal(urls[0], "https://dsn.test/api/v1/emails", "the email controller's URL, pinned");

  // The old code looked for message_id on an EmailSent and threw "no message
  // id" on EVERY email. The new throw names what the vendor actually returned.
  globalThis.fetch = (async () => new Response(JSON.stringify({ object: "EmailSent", weird: 1 }), { status: 200 })) as typeof fetch;
  await assert.rejects(
    () => sendViaUnipile({ account_id: "a", to: "x@y.z", via: "email" }, "s", "t", null),
    /no tracking_id\/provider_id \(got keys: object, weird\)/,
  );

  globalThis.fetch = (async () => new Response(JSON.stringify({ message_id: "chat-9" }), { status: 200 })) as typeof fetch;
  const chatIds = await sendViaUnipile({ account_id: "a", to: "+905", via: "whatsapp" }, "s", "t", null);
  assert.deepEqual(chatIds, { message_id: "chat-9" });

  delete process.env.UNIPILE_API_KEY;
  await assert.rejects(() => sendViaUnipile({ account_id: "a", to: "x@y.z", via: "email" }, "s", "t", null), SendNotConfigured);
});

/* ── parseReceipt — the docs-verified shapes ─────────────────────────────── */

test("parseReceipt: the docs mail_opened payload joins on tracking_id and carries ip/ua/label; clicks carry the url", () => {
  // Verbatim shape from developer.unipile.com/docs/tracking-email (2026-07-30)
  const open = parseReceipt({
    event: "mail_opened", event_id: "s-abc", tracking_id: "trk-1", date: "2024-05-07T15:12:45.073Z",
    email_id: "em-1", account_id: "acc-1", ip: "1.2.3.4", user_agent: "Mozilla/5.0", label: "outreach-42",
    custom_domain: "https://link.navore.ai",
  });
  assert.ok(open);
  assert.equal(open.kind, "opened");
  assert.equal(open.joinId, "trk-1", "X25.2.3: mail joins on tracking_id — joining on message_id was the defect");
  assert.equal(open.providerEventId, "s-abc", "the ledger dedups on the vendor's event_id");
  assert.equal(open.at, "2024-05-07T15:12:45.073Z");
  assert.equal(open.ip, "1.2.3.4");
  assert.equal(open.userAgent, "Mozilla/5.0");
  assert.equal(open.label, "outreach-42");
  assert.equal(open.source, "email");

  const click = parseReceipt({ event: "mail_link_clicked", event_id: "s-def", tracking_id: "trk-1", date: "2024-05-07T16:00:00Z", url: "https://x.test" });
  assert.equal(click?.kind, "clicked");
  assert.equal(click?.url, "https://x.test");

  // Bounce/failure strings map forward-compatibly (the X24.1 loop-closer)
  assert.equal(parseReceipt({ event: "mail_bounced", tracking_id: "t", event_id: "e1" })?.kind, "bounced");
  assert.equal(parseReceipt({ event: "mail_delivery_failed", tracking_id: "t", event_id: "e2" })?.kind, "failed");
  assert.equal(parseReceipt({ event: "mail_opened" }), null, "no join id, nothing to join to");
});

test("parseReceipt: messaging read/delivered synthesize the dedup key (no event_id exists); received/reactions are NOT receipts", () => {
  // Verbatim shape from developer.unipile.com/docs/new-messages-webhook (2026-07-30)
  const read = parseReceipt({
    account_id: "acc-1", account_type: "WHATSAPP", event: "message_read",
    chat_id: "chat-1", timestamp: "2023-09-24T13:49:07.965Z", message_id: "msg-1",
    sender: { attendee_provider_id: "x" }, attendees: [],
  });
  assert.ok(read);
  assert.equal(read.kind, "read");
  assert.equal(read.source, "messaging");
  assert.equal(read.channel, "whatsapp");
  assert.equal(read.providerEventId, "msg:msg-1:message_read:2023-09-24T13:49:07.965Z", "a vendor retry repeats message+event+timestamp");

  assert.equal(parseReceipt({ event: "message_delivered", message_id: "m", timestamp: "2023-09-24T13:49:07.965Z", account_type: "WHATSAPP" })?.kind, "delivered");
  assert.equal(parseReceipt({ event: "message_received", message_id: "m", timestamp: "t", account_type: "WHATSAPP" }), null, "the ingest route owns this one — a phantom receipt otherwise");
  assert.equal(parseReceipt({ event: "message_reaction", message_id: "m", timestamp: "t", account_type: "WHATSAPP" }), null);
  assert.equal(parseReceipt({ event: "delivered", message_id: "m" }), null, "a bare 'delivered' is not a documented event name");
});

/* ── applyTracking — the rollup widens, the invariants hold ──────────────── */

test("applyTracking: reads/deliveries/bounces count like opens, retry-safe, earliest/latest by clock", () => {
  let meta = applyTracking(null, { kind: "read", at: "2026-07-30T10:00:00.000Z" });
  meta = applyTracking(meta, { kind: "read", at: "2026-07-30T10:00:00.000Z" });
  meta = applyTracking(meta, { kind: "delivered", at: "2026-07-30T09:00:00.000Z" });
  meta = applyTracking(meta, { kind: "bounced", at: "2026-07-30T11:00:00.000Z" });
  const t = meta.tracking as Record<string, unknown>;
  assert.equal(t.reads, 1, "a redelivery is one read");
  assert.equal(t.deliveries, 1);
  assert.equal(t.bounces, 1);
  assert.equal(t.first_bounced_at, "2026-07-30T11:00:00.000Z");
  assert.equal(t.last_event_at, "2026-07-30T11:00:00.000Z");
});

/* ── X25.5/#6 — the bounce writeback ─────────────────────────────────────── */

test("markUndeliverable: the bounced address flips, case-insensitively, legacy strings upgrade, everything else survives", () => {
  const before = {
    email: ["Ops@Owner.com", { v: "second@owner.com", status: "deliverable" as const }],
    wa: [{ v: "+905321112233", type: "mobile" as const }],
  };
  const next = markUndeliverable(before, "ops@owner.com", "x25-receipt-bounced");
  assert.ok(next);
  const emails = (next.email as { v: string; status?: string; source?: string }[]);
  assert.equal(emails[0].v, "Ops@Owner.com", "the address itself is never rewritten");
  assert.equal(emails[0].status, "undeliverable");
  assert.equal(emails[0].source, "x25-receipt-bounced");
  assert.equal(emails[1].status, "deliverable", "other addresses untouched");
  assert.deepEqual(next.wa, before.wa, "other channels untouched");

  assert.equal(markUndeliverable(before, "nobody@x.co", "x"), null, "an address we do not hold is named, not invented");
  // …and the send pick after the write: the good address wins; all-dead is NO pick (X25 #6)
  assert.equal(selectSendChannel(next, "email")!.value, "second@owner.com");
  assert.equal(selectSendChannel(markUndeliverable({ email: ["only@x.co"] }, "only@x.co", "x"), "email"), null);
});

/* ── the receipt handler, executed ───────────────────────────────────────── */

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; columns: string[] | null };

/** A per-table supabase fake in the unipile-events.test.ts tradition: records
 *  ops (with filter VALUES and the projection), projects only selected
 *  columns, injects insert errors. */
function fakeDb(
  tables: Record<string, Record<string, unknown>[]>,
  opts: { insertErrors?: Record<string, { message: string; code?: string }> } = {},
) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [], columns: null };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte"]) {
        b[m] = (a?: unknown, c?: unknown) => {
          if (m === "select") rec.columns = typeof a === "string" ? a.split(",").map((s) => s.trim()).filter(Boolean) : null;
          else if (!["order", "limit"].includes(m)) rec.filters.push([m, String(a), c]);
          return chain();
        };
      }
      const project = (r: Record<string, unknown>) => {
        if (!rec.columns || rec.columns.includes("*")) return r;
        const out: Record<string, unknown> = {};
        for (const c of rec.columns) if (c in r) out[c] = r[c];
        return out;
      };
      b.maybeSingle = () => Promise.resolve({ data: rows[0] ? project(rows[0]) : null, error: null });
      b.single = () => Promise.resolve({ data: rows[0] ? project(rows[0]) : null, error: null });
      b.insert = (payload: unknown) => {
        rec.op = "insert"; rec.payload = payload;
        return Promise.resolve({ data: null, error: opts.insertErrors?.[table] ?? null });
      };
      b.update = (payload: unknown) => { rec.op = "update"; rec.payload = payload; return chain(); };
      b.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) =>
        Promise.resolve({ data: rows.map(project), error: null }).then(ok, err);
      return b;
    },
  };
  return { client, ops };
}

const SECRET = "s".repeat(48);
function trackReq(body: unknown) {
  return new NextRequest("https://navore.test/api/webhooks/unipile/tracking", {
    method: "POST", headers: { "x-ingest-secret": SECRET }, body: JSON.stringify(body),
  });
}
async function runTracking(tables: Parameters<typeof fakeDb>[0], body: unknown, opts?: Parameters<typeof fakeDb>[1]) {
  process.env.INGEST_WEBHOOK_SECRET = SECRET;
  const db = fakeDb(tables, opts);
  const res = await handleTracking(trackReq(body), () => db.client as never);
  return { status: res.status, json: await res.json(), ops: db.ops };
}

const OUTREACH = {
  id: "out-1", tenant_id: "t-1", counterparty_id: "co-1",
  meta: { draft: { subject: "s", text: "b" }, tracking_id: "trk-1", provider_message_id: "chat-9", to: "ops@owner.com" },
};

test("a mail_opened lands ONE ledger row with the receipt fields, and the rollup moves once", async () => {
  const body = {
    event: "mail_opened", event_id: "s-abc", tracking_id: "trk-1", date: "2026-07-30T09:12:00Z",
    email_id: "em-1", account_id: "acc-1", ip: "1.2.3.4", user_agent: "Mozilla/5.0", label: "out-1",
  };
  const r = await runTracking({ outreach_log: [OUTREACH], messages: [{ id: "msg-1" }] }, body);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, recorded: true, kind: "opened" });

  const receipt = r.ops.find((o) => o.table === "message_receipts" && o.op === "insert");
  assert.ok(receipt, "the ledger of record gets the row");
  const p = receipt.payload as Record<string, unknown>;
  assert.equal(p.tenant_id, "t-1");
  assert.equal(p.outreach_id, "out-1");
  assert.equal(p.message_id, "msg-1");
  assert.equal(p.kind, "opened");
  assert.equal(p.channel, "email");
  assert.equal(p.occurred_at, "2026-07-30T09:12:00.000Z");
  assert.equal(p.ip, "1.2.3.4");
  assert.equal(p.user_agent, "Mozilla/5.0");
  assert.equal(p.provider_event_id, "s-abc");

  // the join used the MAIL key — a join on the chat key matches nothing here
  const join = r.ops.find((o) => o.table === "outreach_log" && o.op === "select");
  const jf = join!.filters.map(([m, c, v]) => `${m}:${c}=${String(v)}`);
  assert.ok(jf.includes("eq:meta->>tracking_id=trk-1"), `mail joins on tracking_id (X25.2.3): ${jf.join(", ")}`);

  const rollup = r.ops.find((o) => o.table === "outreach_log" && o.op === "update");
  assert.ok(rollup, "the denormalised fast path moves");
  const meta = (rollup!.payload as { meta: Record<string, unknown> }).meta;
  assert.equal((meta.tracking as Record<string, unknown>).opens, 1);
  assert.deepEqual(meta.draft, { subject: "s", text: "b" }, "the rollup merges — the approved draft survives");
});

test("a replayed event (same event_id, delivered twice) is ONE receipt and the rollup does not move twice", async () => {
  // Acceptance #2: the second delivery hits the unique provider_event_id.
  const body = { event: "mail_opened", event_id: "s-abc", tracking_id: "trk-1", date: "2026-07-30T09:12:00Z" };
  const r = await runTracking(
    { outreach_log: [OUTREACH], messages: [{ id: "msg-1" }] },
    body,
    { insertErrors: { message_receipts: { message: "duplicate key", code: "23505" } } },
  );
  assert.equal(r.status, 200, "a replay is answered 200 — a 500 is a retry storm");
  assert.deepEqual(r.json, { ok: true, recorded: true, dedup: true, kind: "opened" });
  assert.equal(r.ops.filter((o) => o.table === "outreach_log" && o.op === "update").length, 0, "the rollup must not move on a replay");
});

test("a receipt for an id we never sent is 200 recorded:false — not a 500, not a retry storm (acceptance #3)", async () => {
  const r = await runTracking({ outreach_log: [], ingested_events: [] }, { event: "mail_opened", event_id: "s-zz", tracking_id: "ghost" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, recorded: false, reason: "not a message we sent" });
  assert.equal(r.ops.filter((o) => o.op === "insert").length, 0, "nothing is written for a stranger's receipt");
});

test("a WhatsApp message_read for a HAND-SENT message records against the filed message (acceptance #4, outbound still OFF)", async () => {
  const body = {
    account_id: "acc-1", account_type: "WHATSAPP", event: "message_read",
    chat_id: "chat-1", timestamp: "2026-07-30T10:00:00Z", message_id: "wa-msg-7",
    sender: { attendee_provider_id: "x" }, attendees: [],
  };
  const r = await runTracking(
    { outreach_log: [], ingested_events: [{ tenant_id: "t-1", message_id: "msg-77" }] },
    body,
  );
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, recorded: true, kind: "read", hand_sent: true });
  const receipt = r.ops.find((o) => o.table === "message_receipts" && o.op === "insert");
  const p = receipt!.payload as Record<string, unknown>;
  assert.equal(p.message_id, "msg-77", "joined through ingested_events to the filed message");
  assert.equal(p.outreach_id, null, "a hand-sent message has no outreach row");
  assert.equal(p.kind, "read");
  assert.equal(p.channel, "whatsapp");
});

test("a bounce marks the address undeliverable (the X24.1 loop closes) and nothing else moves", async () => {
  const contacts = [{
    id: "ct-1",
    channel_ids: { email: [{ v: "ops@owner.com" }, { v: "second@owner.com", status: "deliverable" }] },
  }];
  const r = await runTracking(
    { outreach_log: [OUTREACH], messages: [{ id: "msg-1" }], contacts },
    { event: "mail_bounced", event_id: "s-b1", tracking_id: "trk-1", date: "2026-07-30T12:00:00Z" },
  );
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, recorded: true, kind: "bounced", undeliverable_marked: true });
  const write = r.ops.find((o) => o.table === "contacts" && o.op === "update");
  assert.ok(write, "the bounced address is written back");
  const emails = (write!.payload as { channel_ids: { email: { v: string; status?: string }[] } }).channel_ids.email;
  assert.equal(emails[0].status, "undeliverable");
  assert.equal(emails[1].status, "deliverable", "the survivor is untouched");
  // …and the send pick on the written shape takes the survivor
  assert.equal(selectSendChannel((write!.payload as { channel_ids: never }).channel_ids, "email")!.value, "second@owner.com");
});

test("the plane guard: a receipt NEVER touches willingness, reliability, or the market plane (X25.5)", async () => {
  // Receipts get exactly one job — ordering the follow-up queue. An open count
  // is trivially poisoned by a mail client and must never become a signal.
  const allowed = new Set(["outreach_log", "messages", "message_receipts", "ingested_events", "contacts"]);
  const scenarios = [
    { event: "mail_opened", event_id: "e1", tracking_id: "trk-1", date: "2026-07-30T09:00:00Z" },
    { event: "mail_bounced", event_id: "e2", tracking_id: "trk-1", date: "2026-07-30T10:00:00Z" },
    { account_type: "WHATSAPP", event: "message_read", message_id: "wa-1", timestamp: "2026-07-30T11:00:00Z" },
  ];
  for (const body of scenarios) {
    const r = await runTracking(
      { outreach_log: [OUTREACH], messages: [{ id: "msg-1" }], ingested_events: [{ tenant_id: "t-1", message_id: "m" }], contacts: [] },
      body,
    );
    for (const op of r.ops) {
      assert.ok(allowed.has(op.table), `receipt touched ${op.table} — receipts are not market signal (X25.5)`);
    }
  }
});

test("an unrecognised payload is a 200, a bad secret a 401", async () => {
  const r = await runTracking({}, { event: "message_received", message_id: "m", timestamp: "t", account_type: "WHATSAPP" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, recorded: false, reason: "unrecognised event" });

  process.env.INGEST_WEBHOOK_SECRET = SECRET;
  const res = await handleTracking(
    new NextRequest("https://navore.test/api/webhooks/unipile/tracking", {
      method: "POST", headers: { "x-ingest-secret": "wrong" }, body: "{}",
    }),
    () => fakeDb({}).client as never,
  );
  assert.equal(res.status, 401);
});

/* ── X25.3 — the record ──────────────────────────────────────────────────── */

test("recordOutboundMessage: body to R2, one outbound messages row with ids + provenance; a retry records once", async () => {
  process.env.R2_ACCOUNT_ID = "acct";
  process.env.R2_ACCESS_KEY_ID = "key";
  process.env.R2_SECRET_ACCESS_KEY = "secret";
  const puts: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: { method?: string }) => {
    // aws4fetch signs into a Request — the method can live on EITHER argument
    const method = init?.method ?? (url as { method?: string }).method;
    if (method === "PUT") puts.push(String(url instanceof Request ? url.url : url));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const input = {
    tenantId: "t-1", outreachId: "out-1", contactId: "ct-1", channel: "email",
    proposed: { subject: "MV ALPHA — firm", text: "as proposed" },
    sent: { subject: "MV ALPHA — firm", text: "as EDITED and sent" },
    providerIds: { tracking_id: "trk-1", provider_id: "prv-1" },
    generatedBy: { model: "deepseek/deepseek-v4-flash", capability: "outreach" },
    editedByHuman: true, terminal: "sent" as const, at: "2026-07-30T09:00:00.000Z",
  };

  const fresh = fakeSupabase({ messages: [] });
  const rec = await recordOutboundMessage(fresh.db, input);
  assert.equal(rec.already, false);
  assert.ok(rec.rawRef.startsWith("r2://"));
  assert.equal(puts.length, 1, "the body rides R2 exactly like inbound");

  const msg = fresh.writes.find((w) => w.table === "messages");
  assert.ok(msg, "the messages row is written");
  const row = msg!.row as Record<string, unknown>;
  assert.equal(row.direction, "outbound");
  assert.equal(row.is_own_origin, true, "our own words are the own plane — never extracted back");
  assert.equal(row.outreach_id, "out-1");
  assert.equal(row.contact_id, "ct-1");
  assert.deepEqual(row.provider_ids, { tracking_id: "trk-1", provider_id: "prv-1" });
  assert.deepEqual(row.generated_by, { model: "deepseek/deepseek-v4-flash", capability: "outreach" });
  assert.equal(row.edited_by_human, true, "approved ≠ sent is visible on the row");

  // A retry after a crash between record and outreach-update finds the row
  // and does NOT write a twin.
  const dup = fakeSupabase({ messages: [{ id: "m-existing", raw_ref: "r2://bucket/raw/existing.json" }] });
  const again = await recordOutboundMessage(dup.db, input);
  assert.equal(again.already, true);
  assert.equal(again.messageId, "m-existing");
  assert.equal(dup.writes.filter((w) => w.table === "messages").length, 0, "idempotent per outreach row");
});

test("parseReceipt: a garbage timestamp still yields a REPEAT-STABLE dedup key (the self-hunted dup)", () => {
  // occurred_at falls back to now() on garbage — but the dedup key must not,
  // or every vendor retry mints a fresh key and the ledger doubles.
  const a = parseReceipt({ event: "message_read", message_id: "m1", timestamp: "not-a-date", account_type: "WHATSAPP" });
  const b = parseReceipt({ event: "message_read", message_id: "m1", timestamp: "not-a-date", account_type: "WHATSAPP" });
  assert.ok(a && b);
  assert.equal(a.providerEventId, b.providerEventId, "a retry echoes the raw string — the key follows it, never now()");
  assert.ok(!Number.isNaN(Date.parse(a.at)), "occurred_at itself stays a valid time (named fallback)");
  const missing = parseReceipt({ event: "message_delivered", message_id: "m1", account_type: "WHATSAPP" });
  assert.equal(missing?.providerEventId, "msg:m1:message_delivered:no-ts", "no timestamp degrades to one row per message+event — the honest granularity");
});
