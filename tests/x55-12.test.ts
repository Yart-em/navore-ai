/**
 * X55.12 — receipts: the bounce/fail fall-through defect.
 *
 * The receipts chain is code-complete EXCEPT for one gate: the ingest edge
 * (app/api/ingest/unipile/route.ts) rerouted only opens/clicks to the
 * tracking handler, so a bounce or delivery failure — delivery TRUTH, the
 * event that closes the X24.1/X25.5 deliverability loop — fell through to
 * `ingestEvent` and landed as a sender-null inbound MESSAGE. The gate is now
 * the receipt parser's full event vocabulary (isReceiptEventName), pinned
 * here in agreement with parseReceipt, executed end to end at the route with
 * a stubbed forward, and executed at the handler with a fake db.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { isReceiptEventName, parseReceipt, type ReceiptKind } from "../lib/unipile-events";
import { handleTracking } from "../lib/unipile-tracking";
import { POST as ingestPOST } from "../app/api/ingest/unipile/route";

const SECRET = "s".repeat(48);

/* ── env hygiene: the reroute path needs INGEST_WEBHOOK_SECRET; the
 *  fall-through path must find NO Supabase config, so "the message-ingest
 *  path answered" is a deterministic controlled 500, never a network call. */
const ENV_KEYS = ["INGEST_WEBHOOK_SECRET", "APP_ORIGIN", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"] as const;
let savedEnv: Record<string, string | undefined> = {};
let savedFetch: typeof globalThis.fetch;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.INGEST_WEBHOOK_SECRET = SECRET;
  delete process.env.APP_ORIGIN;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  savedFetch = globalThis.fetch;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  globalThis.fetch = savedFetch;
});

/* ── 1. the full event vocabulary, enumerated ──────────────────────────────
 * Every name the receipt parser turns into a ledger row. The gate and the
 * parser must agree on EVERY one — a name the gate reroutes but the parser
 * cannot read is harmless (the handler acks it, recorded:false); a name the
 * parser reads but the gate does NOT reroute is the X55.12 defect itself. */
const VOCABULARY: { name: string; kind: ReceiptKind; source: "email" | "messaging" }[] = [
  // mail_tracking, documented spellings (docs/tracking-email, 2026-07-30)
  { name: "mail_opened", kind: "opened", source: "email" },
  { name: "mail_link_clicked", kind: "clicked", source: "email" },
  // mail_tracking, pre-X25 / shape spellings parseReceipt still maps
  { name: "opened", kind: "opened", source: "email" },
  { name: "clicked", kind: "clicked", source: "email" },
  { name: "link_clicked", kind: "clicked", source: "email" },
  { name: "mail_opened_pixel", kind: "opened", source: "email" },
  { name: "mail_clicked", kind: "clicked", source: "email" },
  // bounces — the X55.12 defect family: delivery truth, never a message row
  { name: "bounced", kind: "bounced", source: "email" },
  { name: "mail_bounced", kind: "bounced", source: "email" },
  { name: "email_bounced", kind: "bounced", source: "email" },
  // delivery failures — the second half of the defect family
  { name: "failed", kind: "failed", source: "email" },
  { name: "mail_failed", kind: "failed", source: "email" },
  { name: "delivery_failed", kind: "failed", source: "email" },
  { name: "mail_delivery_failed", kind: "failed", source: "email" },
  // the messaging feed's receipts (docs/new-messages-webhook, 2026-07-30)
  { name: "message_read", kind: "read", source: "messaging" },
  { name: "message_delivered", kind: "delivered", source: "messaging" },
  { name: "message_failed", kind: "failed", source: "messaging" },
];

/** What is NOT a receipt: the parser returns null AND the gate stays shut.
 *  message_received is the ingest route's own event — rerouting it would
 *  double-process it into phantom receipts. */
const NOT_RECEIPTS = [
  "message_received",
  "message_reaction",
  "message_edited",
  "message_deleted",
  "conversation_reopened", // contains "open" — the L2c guard
  "open_rate_report", // contains "open" — not a receipt
  "mail_delivered", // not a documented event name — stays unrecognised (parseReceipt docstring)
  "delivered", // bare — not the mail family, not the messaging spelling
  "account_status_changed",
  "",
];

function receiptPayloadFor(name: string, source: "email" | "messaging"): Record<string, unknown> {
  return source === "email"
    ? { event: name, event_id: `ev-${name}`, tracking_id: "trk-1", date: "2026-08-24T09:00:00Z" }
    : { event: name, message_id: "msg-1", timestamp: "2026-08-24T09:00:00Z", account_type: "whatsapp" };
}

test("X55.12: the full receipt vocabulary — the reroute gate and the parser agree on every name", () => {
  for (const { name, kind, source } of VOCABULARY) {
    assert.equal(isReceiptEventName(name), true, `gate must reroute ${name}`);
    const ev = parseReceipt(receiptPayloadFor(name, source));
    assert.ok(ev, `parseReceipt must parse ${name}`);
    assert.equal(ev.kind, kind, `${name} parses as ${kind}`);
    assert.equal(ev.source, source, `${name} is the ${source} feed`);
  }
});

test("X55.12: non-receipt vocabulary — the gate stays shut AND the parser returns null (agreement, both directions)", () => {
  for (const name of NOT_RECEIPTS) {
    assert.equal(isReceiptEventName(name), false, `gate must NOT reroute "${name}"`);
    assert.equal(parseReceipt(receiptPayloadFor(name, "email")), null, `parser must refuse "${name}" (mail shape)`);
    assert.equal(parseReceipt(receiptPayloadFor(name, "messaging")), null, `parser must refuse "${name}" (messaging shape)`);
  }
});

/* ── 2. the ingest edge, executed ──────────────────────────────────────────
 * The reroute forwards to /api/webhooks/unipile/tracking over global fetch —
 * stubbed here, so "rerouted" and "never touched the message path" are both
 * observable. (A fall-through in this env ends in the controlled 500 from
 * ingestEvent's missing Supabase config — see the last test of this block.) */

interface Forward { url: string; secret: string | null; body: unknown }

function stubForward(reply: Record<string, unknown> = { ok: true, recorded: true }): Forward[] {
  const calls: Forward[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      url: String(input),
      secret: (init?.headers as Record<string, string> | undefined)?.["x-ingest-secret"] ?? null,
      body: JSON.parse(String(init?.body ?? "null")),
    });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return calls;
}

async function postIngest(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await ingestPOST(
    new NextRequest("https://navore.test/api/ingest/unipile", {
      method: "POST",
      headers: { "x-ingest-secret": SECRET, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

test("X55.12: a bounce event reroutes to the receipts handler — even carrying a recipient email (the shape the old heuristic excluded)", async () => {
  const calls = stubForward({ ok: true, recorded: true, kind: "bounced" });
  const bounce = {
    event: "mail_bounced", event_id: "ev-b1", tracking_id: "trk-1",
    email: "ops@owner.com", // bounces carry the recipient — the old `email == null` heuristic refused exactly these
    date: "2026-08-24T09:00:00Z", account_id: "acc-1",
  };
  const r = await postIngest(bounce);
  // status 200 + rerouted is the proof this NEVER reached ingestEvent —
  // the message path in this env can only answer the controlled 500
  assert.equal(r.status, 200);
  assert.equal(r.json.rerouted, "tracking");
  assert.equal(r.json.kind, "bounced", "the receipts handler's verdict rides the response");
  assert.equal(calls.length, 1, "exactly one forward, no message-ingest attempt");
  assert.ok(calls[0].url.endsWith("/api/webhooks/unipile/tracking"), `forwarded to the receipts route: ${calls[0].url}`);
  assert.equal(calls[0].secret, SECRET, "the forward authenticates with the worker secret, never the query token");
  assert.deepEqual(calls[0].body, bounce, "the event is forwarded verbatim");
});

test("X55.12: delivery failures reroute — mail_failed and the messaging feed's message_failed", async () => {
  for (const event of ["mail_failed", "message_failed"]) {
    const calls = stubForward({ ok: true, recorded: true, kind: "failed" });
    const r = await postIngest(
      event === "message_failed"
        ? { event, message_id: "m-1", timestamp: "2026-08-24T09:00:00Z", account_type: "whatsapp", account_id: "acc-1" }
        : { event, event_id: "ev-f1", tracking_id: "trk-1", date: "2026-08-24T09:00:00Z", account_id: "acc-1" },
    );
    assert.equal(r.status, 200);
    assert.equal(r.json.rerouted, "tracking", `${event} is a receipt, never a message-ingest row`);
    assert.equal(calls.length, 1);
  }
});

test("X55.12: opens still reroute (the pre-existing split is not narrowed)", async () => {
  const calls = stubForward({ ok: true, recorded: true, kind: "opened" });
  const r = await postIngest({
    event: "mail_opened", event_id: "ev-o1", tracking_id: "trk-1",
    date: "2026-08-24T09:00:00Z", account_id: "acc-1",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.rerouted, "tracking");
  assert.equal(calls.length, 1);
});

test("X55.12: unknown event vocabulary still falls through safely — no reroute, the message path answers in control", async () => {
  const calls = stubForward();
  const r = await postIngest({
    event: "message_received", message_id: "m-9", account_id: "acc-1",
    timestamp: "2026-08-24T09:00:00Z", account_type: "whatsapp",
    sender: { identifier: "+41790000000" }, attendees: [],
  });
  assert.equal(calls.length, 0, "an inbound message is NEVER forwarded to the receipts handler");
  // The fall-through reaches ingestEvent, which — with no Supabase env in
  // this test — answers the route's controlled 500, not a crash, not a 2xx.
  // (In production this same path is the normal message-ingest write.)
  assert.equal(r.status, 500);
  assert.match(String(r.json.error), /Supabase is not configured/, "the message-ingest path answered — the event was never misrouted");
});

test("X55.12: even a FAILED forward never falls through to message-ingest (the standing rule, re-pinned on the new gate)", async () => {
  globalThis.fetch = (async () => { throw new Error("socket hang up"); }) as typeof globalThis.fetch;
  const r = await postIngest({ event: "mail_bounced", event_id: "ev-b2", tracking_id: "trk-1", date: "2026-08-24T09:00:00Z" });
  assert.equal(r.status, 200, "a 5xx here would invite a vendor retry storm");
  assert.equal(r.json.rerouted, "tracking");
  assert.equal(r.json.recorded, false, "named as not-recorded — never silently ingested as a message");
});

/* ── 3. the receipts handler, executed — a bounce lands the ledger row ──────
 * (fake db that APPLIES the eq filters, the x52-1 pattern: a fake that
 * returns rows[0] regardless makes the join assertions vacuous.) */
type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };

function jsonPathValue(row: Record<string, unknown>, col: string): unknown {
  const m = /^(\w+)->>(\w+)$/.exec(col);
  if (!m) return row[col];
  const parent = row[m[1]];
  return parent && typeof parent === "object" ? (parent as Record<string, unknown>)[m[2]] : undefined;
}

function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "limit", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      const filtered = () =>
        rows.filter((r) => rec.filters.every(([m, c, v]) => m !== "eq" || String(jsonPathValue(r, c)) === String(v)));
      b.maybeSingle = () => Promise.resolve({ data: rec.op === "insert" ? null : (filtered()[0] ?? null), error: null });
      b.single = b.maybeSingle;
      b.insert = (payload: unknown) => { rec.op = "insert"; rec.payload = payload; rows.push(payload as never); return chain(); };
      b.update = (payload: unknown) => { rec.op = "update"; rec.payload = payload; return chain(); };
      b.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) =>
        Promise.resolve(rec.op === "insert" ? { data: null, error: null } : { data: filtered(), error: null }).then(ok, err);
      return b;
    },
  };
  return { client, ops, tables };
}

const OUTREACH_ID = "0a7eac40-0000-4000-8000-0000000000b1";
const OUTREACH = {
  id: OUTREACH_ID,
  tenant_id: "t-1",
  counterparty_id: "co-1",
  meta: { draft: { subject: "s", text: "b" }, tracking_id: "trk-stored", to: "ops@owner.com" },
};

test("X55.12: a bounced receipt lands a message_receipts row (delivery truth) — and NEVER a message-ingest row", async () => {
  const db = fakeDb({
    outreach_log: [OUTREACH],
    messages: [{ id: "msg-1", outreach_id: OUTREACH_ID, direction: "outbound" }],
    contacts: [{ id: "c-1", company_id: "co-1", tenant_id: "t-1", channel_ids: { email: ["ops@owner.com"] } }],
    message_receipts: [],
    ingested_events: [],
  });
  const res = await handleTracking(
    new NextRequest("https://navore.test/api/webhooks/unipile/tracking", {
      method: "POST",
      headers: { "x-ingest-secret": SECRET, "content-type": "application/json" },
      body: JSON.stringify({
        event: "mail_bounced", event_id: "ev-b1", tracking_id: "trk-stored",
        date: "2026-08-24T09:12:00Z", email: "ops@owner.com", label: OUTREACH_ID, account_id: "acc-1",
      }),
    }),
    () => db.client as never,
  );
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(json, { ok: true, recorded: true, kind: "bounced", undeliverable_marked: true });

  const receipt = db.ops.find((o) => o.table === "message_receipts" && o.op === "insert");
  assert.ok(receipt, "the ledger of record gets the bounce — the row the fall-through used to deny it");
  const p = receipt!.payload as Record<string, unknown>;
  assert.equal(p.kind, "bounced");
  assert.equal(p.outreach_id, OUTREACH_ID);
  assert.equal(p.tenant_id, "t-1");

  assert.equal(db.ops.filter((o) => o.op === "insert" && (o.table === "messages" || o.table === "ingested_events")).length, 0,
    "a receipt NEVER writes the message-ingest plane");

  // the X24.1/X25.5 loop closes: the dead address is marked, the send worker
  // stops re-picking it
  const mark = db.ops.find((o) => o.table === "contacts" && o.op === "update");
  assert.ok(mark, "the bounce marks the address undeliverable");
  const channels = (mark!.payload as { channel_ids: { email: { v: string; status?: string }[] } }).channel_ids;
  assert.equal(channels.email[0].status, "undeliverable");

  // and the rollup rides the outreach row (first_bounced_at, bounces count)
  const rollup = db.ops.find((o) => o.table === "outreach_log" && o.op === "update");
  assert.ok(rollup, "the denormalised rollup moves too");
  const meta = (rollup!.payload as { meta: { tracking: Record<string, unknown> } }).meta;
  assert.equal(meta.tracking.bounces, 1);
  assert.equal(typeof meta.tracking.first_bounced_at, "string");
});
