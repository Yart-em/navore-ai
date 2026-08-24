/**
 * X55.3 — WhatsApp-primary becomes real in the PRODUCT lane (X42.12 wins
 * over X25.3): the flag's default is ON (`WHATSAPP_OUTBOUND_ENABLED=false`
 * remains the deliberate env override) and the send worker reads it at CALL
 * TIME — so this file pins both states in one process.
 *
 * What is pinned:
 *   - flag ON: a WA-queued, WA-capable row (the X55.11 honored channel + an
 *     X42.33(e) re-classified mobile) sends via the WA provider path
 *     (POST /messages), and the receipt + meta record the channel — NEVER an
 *     email substitution;
 *   - flag ON: the own-channel wall (the queue-time own-identity blocklist)
 *     and the review buffer (meta.send_after) apply unchanged;
 *   - flag ON: the X42.12(b) shadow on an email to a WA-known counterparty
 *     actually SENDS (wa_shadow_sent) and BOTH messages record (the record's
 *     idempotency is per-channel since X55.3) — flag OFF it parks NAMED
 *     (wa_shadow_deferred);
 *   - flag OFF (the override): a WA-queued row is the named defer
 *     (channel_refusals), never an email, never silent;
 *   - no WA account / no re-classified mobile: named refusals, zero provider
 *     calls;
 *   - the X55.11 resolveQueuedChannel default follows the flag both ways.
 *
 * The side campaign kit (map_outbound_queue) is separate and untouched.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { runMcpAction } from "../lib/mcp/dispatch";
import { runOutreachSend, resolveQueuedChannel, waOutboundEnabled, waShadowText } from "../lib/outreach/send";

const SECRET = "s".repeat(48);
const TENANT = "00000000-0000-4000-8000-0000000000aa";
const USER_ID = "00000000-0000-4000-8000-00000000bb01";
const COMPANY = "00000000-0000-4000-8000-00000000c001";
const CONTACT = "00000000-0000-4000-8000-00000000d001";

/* ── env hygiene (the x55-11 pattern): Unipile + R2 keys for the send leg
 *  (the fetch stub answers both); Supabase ABSENT so no path reaches a real
 *  client; the WA flag is DELETED here = the X55.3 default-ON state — a test
 *  that wants the override sets "false" itself (the worker reads the env at
 *  call time now, so the pin lands per test). */
const ENV_KEYS = [
  "INGEST_WEBHOOK_SECRET", "UNIPILE_API_KEY", "UNIPILE_DSN",
  "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY",
  "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "WHATSAPP_OUTBOUND_ENABLED",
] as const;
let savedEnv: Record<string, string | undefined> = {};
let savedFetch: typeof globalThis.fetch;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.INGEST_WEBHOOK_SECRET = SECRET;
  process.env.UNIPILE_API_KEY = "test-key";
  process.env.UNIPILE_DSN = "https://unipile.test/api/v1";
  process.env.R2_ACCOUNT_ID = "test";
  process.env.R2_ACCESS_KEY_ID = "test";
  process.env.R2_SECRET_ACCESS_KEY = "test";
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.WHATSAPP_OUTBOUND_ENABLED;
  savedFetch = globalThis.fetch;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  globalThis.fetch = savedFetch;
});

/* ── the STATEFUL fake, copied from tests/x55-11.test.ts: inserts land,
 *  updates apply to the filtered rows, selects honor eq/neq/is/not/in/ilike/
 *  comparisons + the send_after or(). Unknown or() conditions THROW, never
 *  silently pass. */
type Row = Record<string, unknown>;

function jsonPathValue(row: Row, col: string): unknown {
  const m = /^(\w+)->>(\w+)$/.exec(col);
  if (!m) return row[col];
  const parent = row[m[1]];
  return parent && typeof parent === "object" ? (parent as Row)[m[2]] : undefined;
}

function statefulDb(seed: Record<string, Row[]>) {
  const base: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) base[k] = v.map((r) => ({ ...r }));
  const tables = new Proxy(base, {
    get: (t, k) => (t[k as string] ??= []),
  });
  let n = 0;
  const mintId = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

  const builder = (table: string) => {
    tables[table] ??= [];
    const filters: ((r: Row) => boolean)[] = [];
    const orders: { col: string; asc: boolean }[] = [];
    let limitN: number | null = null;
    let pendingUpdate: Row | null = null;
    let inserted: Row[] | null = null;
    let singleMode: "single" | "maybeSingle" | null = null;

    const cmp = (x: unknown, v: unknown): number => (String(x) < String(v) ? -1 : String(x) > String(v) ? 1 : 0);
    const resolveData = (): Row[] => {
      if (inserted) return inserted;
      let rows = tables[table].filter((r) => filters.every((f) => f(r)));
      if (pendingUpdate) for (const r of rows) Object.assign(r, pendingUpdate);
      for (const o of [...orders].reverse()) {
        rows = [...rows].sort((a, b) => {
          const av = jsonPathValue(a, o.col);
          const bv = jsonPathValue(b, o.col);
          if (av == null && bv == null) return 0;
          if (av == null) return o.asc ? -1 : 1;
          if (bv == null) return o.asc ? 1 : -1;
          return cmp(av, bv) * (o.asc ? 1 : -1);
        });
      }
      if (limitN != null) rows = rows.slice(0, limitN);
      return rows;
    };

    const b: Record<string, unknown> = {};
    const chain = () => b;
    b.select = () => chain();
    b.eq = (col: string, v: unknown) => { filters.push((r) => String(jsonPathValue(r, col) ?? "") === String(v ?? "")); return chain(); };
    b.neq = (col: string, v: unknown) => { filters.push((r) => String(jsonPathValue(r, col) ?? "") !== String(v ?? "")); return chain(); };
    b.is = (col: string, v: unknown) => { filters.push((r) => (v === null ? jsonPathValue(r, col) == null : jsonPathValue(r, col) === v)); return chain(); };
    b.not = (col: string, op: unknown, v: unknown) => { filters.push((r) => (op === "is" && v === null ? jsonPathValue(r, col) != null : true)); return chain(); };
    b.in = (col: string, vals: unknown[]) => { const set = new Set(vals.map(String)); filters.push((r) => set.has(String(jsonPathValue(r, col) ?? ""))); return chain(); };
    b.ilike = (col: string, pattern: string) => {
      const re = new RegExp("^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$", "i");
      filters.push((r) => { const v = jsonPathValue(r, col); return typeof v === "string" && re.test(v); });
      return chain();
    };
    for (const m of ["gt", "gte", "lt", "lte"] as const) {
      b[m] = (col: string, v: unknown) => {
        filters.push((r) => {
          const x = jsonPathValue(r, col);
          if (x == null || v == null) return false;
          const c = cmp(x, v);
          return m === "gt" ? c > 0 : m === "gte" ? c >= 0 : m === "lt" ? c < 0 : c <= 0;
        });
        return chain();
      };
    }
    b.or = (expr: string) => {
      const conds = expr.split(",").map((part) => {
        const m = /^([\w>\-]+?)\.(is\.null|is\.not\.null|eq|neq|lt|lte|gt|gte)(?:\.(.*))?$/.exec(part.trim());
        if (!m) throw new Error(`statefulDb: unsupported or-condition "${part}"`);
        const [, col, op, raw] = m;
        return (r: Row): boolean => {
          const x = jsonPathValue(r, col);
          if (op === "is.null") return x == null;
          if (op === "is.not.null") return x != null;
          if (x == null || raw == null) return false;
          const c = cmp(x, raw);
          return op === "eq" ? c === 0 : op === "neq" ? c !== 0 : op === "lt" ? c < 0 : op === "lte" ? c <= 0 : op === "gt" ? c > 0 : c >= 0;
        };
      });
      filters.push((r) => conds.some((c) => c(r)));
      return chain();
    };
    b.order = (col: string, opts?: { ascending?: boolean }) => { orders.push({ col, asc: opts?.ascending !== false }); return chain(); };
    b.limit = (n: number) => { limitN = n; return chain(); };
    b.range = () => chain();
    b.insert = (row: Row) => {
      const filled = { ...row };
      if (filled.id === undefined) filled.id = mintId();
      if (filled.created_at === undefined) filled.created_at = new Date().toISOString();
      tables[table].push(filled);
      inserted = [filled];
      return chain();
    };
    b.update = (patch: Row) => { pendingUpdate = patch; return chain(); };
    b.single = () => { singleMode = "single"; return chain(); };
    b.maybeSingle = () => { singleMode = "maybeSingle"; return chain(); };
    b.then = (ok: (v: { data: unknown; error: unknown }) => unknown, err?: (e: unknown) => unknown) => {
      const rows = resolveData();
      if (singleMode === "single") {
        const p = rows.length === 1
          ? { data: rows[0], error: null }
          : { data: null, error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" } };
        return Promise.resolve(p).then(ok, err);
      }
      if (singleMode === "maybeSingle") return Promise.resolve({ data: rows[0] ?? null, error: null }).then(ok, err);
      return Promise.resolve({ data: rows, error: null }).then(ok, err);
    };
    return b;
  };
  return { db: { from: (t: string) => builder(t) } as unknown as SupabaseClient, tables };
}

/** Unipile + R2 behind one stub; every call captured. The reply shape follows
 *  the controller (X25.2.3): chat sends return message_id, mail sends the
 *  EmailSent bundle. */
interface NetCall { url: string; body: unknown }
function stubNet(): NetCall[] {
  const calls: NetCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    // aws4fetch (the R2 writer) hands fetch a signed Request object, not a string
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.includes("unipile.test")) {
      const reply = url.endsWith("/messages")
        ? { message_id: "wa-msg-1" }
        : { object: "EmailSent", tracking_id: "trk-x553", provider_id: "pid-1" };
      return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("r2.cloudflarestorage.com")) return new Response("{}", { status: 200 });
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof globalThis.fetch;
  return calls;
}

const BOTH_CHANNELS = { email: ["ops@owner.com"], wa: [{ v: "+41790000000", type: "mobile" }] };
const BOTH_ACCOUNTS = [
  { tenant_id: TENANT, provider_account_id: "acc-email", channel: "email", status: "active" },
  { tenant_id: TENANT, provider_account_id: "acc-wa", channel: "whatsapp", status: "active" },
];

function waQueuedRow(id: string, sendAfter = "2020-01-01T00:00:00Z"): Row {
  return {
    id, tenant_id: TENANT, counterparty_id: COMPANY, contact_id: CONTACT, imo: null, cargo_order_id: null,
    approved_by: USER_ID, approved_at: "2026-08-24T08:00:00Z",
    status: "approved", sent_at: null, wave: 1, created_at: "2026-08-24T08:00:00Z",
    meta: { draft: { subject: "WA nudge", text: "hello on WhatsApp" }, channel: "whatsapp", to: "+41790000000", send_after: sendAfter, source: "mcp_desk" },
  };
}

function seedQueue(over: { accounts?: Row[]; contactChannels?: Row; extraRows?: Row[] } = {}) {
  return statefulDb({
    outreach_log: over.extraRows ?? [],
    tenants: [{ id: TENANT, tracking_enabled: false }],
    channel_accounts: over.accounts ?? BOTH_ACCOUNTS,
    contacts: [{
      id: CONTACT, tenant_id: TENANT, company_id: COMPANY,
      channel_ids: over.contactChannels ?? BOTH_CHANNELS, reply_status: null,
    }],
  });
}

/* ── flag ON (the X55.3 default) ─────────────────────────────────────────── */

test("X55.3: flag ON — a WA-queued, WA-capable row sends via the WA provider path; the channel is on the receipt and the meta", async () => {
  const ROW_ID = "00000000-0000-4000-8000-000000000051";
  const st = seedQueue({ extraRows: [waQueuedRow(ROW_ID)] });
  const row = st.tables.outreach_log[0];

  const calls = stubNet();
  const stats = await runOutreachSend(10, st.db);
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.sent, 1, "the honored WA channel actually sends now (X55.11 + the flip)");
  assert.equal(stats.channel_refusals ?? 0, 0);

  // the provider call: the CHAT controller with the WA account and the mobile
  const unipile = calls.filter((c) => c.url.includes("unipile.test"));
  assert.equal(unipile.length, 1, "exactly one provider call");
  assert.ok(unipile[0].url.endsWith("/messages"), "the chat controller — NEVER the email one");
  const body = unipile[0].body as { account_id: string; to: string; text: string };
  assert.equal(body.account_id, "acc-wa", "the own-channel wall: the WA account, never the email one");
  assert.equal(body.to, "+41790000000", "the re-classified mobile (X42.33(e))");
  assert.equal(body.text, "hello on WhatsApp", "the APPROVED draft, never a template");

  // the receipt + the meta record the channel
  assert.equal(row.status, "sent");
  const meta = row.meta as Row;
  assert.equal(meta.via, "whatsapp");
  assert.equal(meta.to, "+41790000000");
  assert.equal(meta.provider_message_id, "wa-msg-1", "the chat receipt join key is stored (X25.2.3)");
  assert.equal(meta.tracked, false, "tracking_options are an email-send concept (X25.6)");
  const rec = st.tables.messages.find((m) => m.outreach_id === ROW_ID && m.direction === "outbound");
  assert.ok(rec, "the outbound messages row rides the outreach id (X25.3)");
  assert.equal(rec!.channel, "whatsapp", "the record carries the channel the message went out on");
  assert.equal((rec!.provider_ids as Row).message_id, "wa-msg-1");
});

test("X55.3: flag ON — the review buffer holds: a future send_after is invisible to the claim", async () => {
  const ROW_ID = "00000000-0000-4000-8000-000000000052";
  const future = new Date(Date.now() + 30 * 60_000).toISOString();
  const st = seedQueue({ extraRows: [waQueuedRow(ROW_ID, future)] });
  const row = st.tables.outreach_log[0];

  const calls = stubNet();
  const stats = await runOutreachSend(10, st.db);
  assert.equal(stats.scanned, 0, "the review buffer filters the row before the claim (X42.17(c))");
  assert.equal(stats.sent, 0);
  assert.equal(calls.filter((c) => c.url.includes("unipile.test")).length, 0, "nothing leaves early");
  assert.equal(row.status, "approved");
  assert.equal((row.meta as Row).sending_at, undefined, "never claimed");
});

test("X55.3: flag ON — the own-channel wall still refuses the desk's own number before any row; the queue note follows the flag", async () => {
  const st = statefulDb({
    contacts: [{ id: CONTACT, tenant_id: TENANT, company_id: COMPANY, confirmed_by_user: true, channel_ids: BOTH_CHANNELS }],
  });
  const db = st.db;
  const queue = (params: Record<string, unknown>) =>
    runMcpAction({ db, origin: "https://navore.test", secret: SECRET }, "queue_message", TENANT, params);

  // the desk's OWN number (the X42.17c blocklist) — hard-refused, no row
  const own = await queue({ channel: "whatsapp", recipient: "+41 76 593 5703", body: "hi" });
  assert.equal((own.body as Row).refused, true);
  assert.match(String((own.body as Row).reason), /own identities/);
  assert.equal(st.tables.outreach_log.length, 0, "the hard rule writes nothing — the flip does not weaken the wall");

  // a legit WA queue with the flag ON: no disabled-note, the channel rides meta
  const ok = await queue({ channel: "whatsapp", recipient: "+41790000000", body: "hello on WhatsApp", contact_id: CONTACT, company_id: COMPANY, send_after: "2020-01-01T00:00:00Z" });
  const okBody = ok.body as Row;
  assert.equal(okBody.queued, true, `queues clean: ${JSON.stringify(okBody)}`);
  assert.equal(okBody.channel_note, undefined, "the default is ON — no defer note");
  assert.equal((st.tables.outreach_log.find((r) => r.id === okBody.id)!.meta as Row).channel, "whatsapp");

  // with the override OFF the note names the refusal — still never a substitution
  process.env.WHATSAPP_OUTBOUND_ENABLED = "false";
  const off = await queue({ channel: "whatsapp", recipient: "+41790000000", body: "hello again", company_id: "00000000-0000-4000-8000-00000000c0de", send_after: "2020-01-01T00:00:00Z" });
  const offBody = off.body as Row;
  assert.equal(offBody.queued, true);
  assert.match(String(offBody.channel_note), /disabled \(WHATSAPP_OUTBOUND_ENABLED=false/, "the override is named at queue time");
  assert.match(String(offBody.channel_note), /never substituted to email/);
});

/* ── flag OFF (the deliberate env override) ──────────────────────────────── */

test("X55.3: flag OFF — the WA-queued row is the NAMED defer: refused loudly, handed back, never an email", async () => {
  process.env.WHATSAPP_OUTBOUND_ENABLED = "false";
  const ROW_ID = "00000000-0000-4000-8000-000000000054";
  const st = seedQueue({ extraRows: [waQueuedRow(ROW_ID)] });
  const row = st.tables.outreach_log[0];

  const calls = stubNet();
  const stats = await runOutreachSend(10, st.db);
  assert.equal(stats.sent, 0);
  assert.equal(stats.channel_refusals, 1, "counted as what it is — never a silent park");
  assert.ok(
    stats.errors.some((e) => e.includes(ROW_ID) && /channel refusal/.test(e) && /disabled/.test(e)),
    "loud on the run's audit",
  );
  assert.equal(calls.filter((c) => c.url.includes("unipile.test")).length, 0,
    "NEVER an email substitution — the email account and address both exist and nothing was mailed");
  assert.equal(row.status, "approved", "the claim is handed back — the row waits for the override to lift");
  assert.match(String((row.meta as Row).unclaimed_reason), /^channel_refused: /, "the refusal is named ON the row");
});

/* ── the X42.12(b) shadow, live for the first time ───────────────────────── */

test("X55.3: the WA shadow SENDS with the flag on (both messages record); with the override off it parks NAMED", async () => {
  const emailQueuedRow = (id: string): Row => ({
    id, tenant_id: TENANT, counterparty_id: COMPANY, contact_id: CONTACT, imo: null, cargo_order_id: null,
    approved_by: USER_ID, approved_at: "2026-08-24T08:00:00Z",
    status: "approved", sent_at: null, wave: 1, created_at: "2026-08-24T08:00:00Z",
    meta: { draft: { subject: "Open tonnage — MV HIZIR", text: "terms inside" }, channel: "email", to: "ops@owner.com", send_after: "2020-01-01T00:00:00Z", source: "mcp_desk" },
  });

  // ON: the email carries the terms, the WA shadow carries the nudge — both record
  const on = seedQueue({ extraRows: [emailQueuedRow("00000000-0000-4000-8000-000000000055")] });
  const calls = stubNet();
  const onStats = await runOutreachSend(10, on.db);
  assert.deepEqual(onStats.errors, []);
  assert.equal(onStats.sent, 1);
  assert.equal(onStats.wa_shadow_sent, 1, "the shadow actually leaves now");
  assert.equal(onStats.wa_shadow_deferred ?? 0, 0);
  const mail = calls.find((c) => c.url.endsWith("/emails"));
  const shadow = calls.find((c) => c.url.endsWith("/messages"));
  assert.ok(mail && shadow, "two provider calls: the email AND its shadow");
  const shadowBody = shadow!.body as { account_id: string; to: string; text: string };
  assert.equal(shadowBody.account_id, "acc-wa");
  assert.equal(shadowBody.to, "+41790000000");
  assert.equal(shadowBody.text, waShadowText("Open tonnage — MV HIZIR"), "the named v1 template");
  const recs = on.tables.messages.filter((m) => m.outreach_id === "00000000-0000-4000-8000-000000000055" && m.direction === "outbound");
  assert.deepEqual(recs.map((m) => m.channel).sort(), ["email", "whatsapp"],
    "BOTH messages record — the record's idempotency is per-channel since X55.3, so the shadow is not swallowed by the email's row");
  const shadowRec = recs.find((m) => m.channel === "whatsapp")!;
  assert.equal((shadowRec.generated_by as Row).kind, "wa_shadow_template");
  assert.equal((shadowRec.provider_ids as Row).message_id, "wa-msg-1", "the shadow's chat receipt join key");
  assert.equal((on.tables.outreach_log[0].meta as Row).via, "email", "the primary send's channel is still honored as queued");

  // OFF: the email sends, the shadow parks — counted, named, never silent
  process.env.WHATSAPP_OUTBOUND_ENABLED = "false";
  const off = seedQueue({ extraRows: [emailQueuedRow("00000000-0000-4000-8000-000000000056")] });
  const offCalls = stubNet();
  const offStats = await runOutreachSend(10, off.db);
  assert.deepEqual(offStats.errors, []);
  assert.equal(offStats.sent, 1, "the email itself is unaffected by the WA override");
  assert.equal(offStats.wa_shadow_deferred, 1, "the park is NAMED on the run stats");
  assert.equal(offStats.wa_shadow_sent ?? 0, 0);
  assert.equal(offCalls.filter((c) => c.url.endsWith("/messages")).length, 0, "no WA call under the override");
  assert.equal(off.tables.messages.filter((m) => m.direction === "outbound").length, 1, "only the email records");
});

/* ── the named refusals, flag ON ─────────────────────────────────────────── */

test("X55.3: flag ON — no WA account and no re-classified mobile are NAMED refusals, never an email substitution", async () => {
  // no WA account on the tenant — the email account+address exist and MUST NOT be used
  const noAcc = seedQueue({
    accounts: [{ tenant_id: TENANT, provider_account_id: "acc-email", channel: "email", status: "active" }],
    extraRows: [waQueuedRow("00000000-0000-4000-8000-000000000057")],
  });
  const callsA = stubNet();
  const a = await runOutreachSend(10, noAcc.db);
  assert.equal(a.sent, 0);
  assert.equal(a.channel_refusals, 1);
  assert.ok(a.errors.some((e) => /no active WhatsApp account/.test(e) && /refusing to substitute email/.test(e)));
  assert.equal(callsA.filter((c) => c.url.includes("unipile.test")).length, 0, "no provider call at all");
  assert.equal(noAcc.tables.outreach_log[0].status, "approved", "handed back, not wedged");

  // a landline is not a fallback (X42.33(e)) — the WA account exists, the mobile does not
  const landline = seedQueue({
    contactChannels: { email: ["ops@owner.com"], wa: [{ v: "+90 212 555 0000", type: "landline" }] },
    extraRows: [waQueuedRow("00000000-0000-4000-8000-000000000058")],
  });
  const callsB = stubNet();
  const b = await runOutreachSend(10, landline.db);
  assert.equal(b.sent, 0);
  assert.equal(b.channel_refusals, 1);
  assert.ok(b.errors.some((e) => /MOBILE/.test(e) && /refusing to substitute email/.test(e)));
  assert.equal(callsB.filter((c) => c.url.includes("unipile.test")).length, 0, "still never an email substitution");
});

/* ── the X55.11 integration, pinned in both flag states ──────────────────── */

test("X55.3: resolveQueuedChannel's default follows the env flag both ways; the explicit pin still wins", () => {
  const contact = { channel_ids: BOTH_CHANNELS };
  const accounts = BOTH_ACCOUNTS.map(({ provider_account_id, channel }) => ({ provider_account_id, channel }));

  // default-ON state (the env is deleted in beforeEach)
  assert.equal(waOutboundEnabled(), true, "X55.3: the default flipped ON");
  const honored = resolveQueuedChannel(contact, accounts, "whatsapp");
  assert.deepEqual(honored, { target: { account_id: "acc-wa", to: "+41790000000", via: "whatsapp" }, refusal: null },
    "the X55.11 honoring is live by default now");

  process.env.WHATSAPP_OUTBOUND_ENABLED = "false";
  try {
    assert.equal(waOutboundEnabled(), false);
    const deferred = resolveQueuedChannel(contact, accounts, "whatsapp");
    assert.equal(deferred.target, null);
    assert.match(deferred.refusal!, /disabled.*WHATSAPP_OUTBOUND_ENABLED.*refusing to substitute email/,
      "the override restores the named defer — never the email target");
    // the explicit parameter pins a state regardless of the env (the X55.11 test seam)
    assert.ok(resolveQueuedChannel(contact, accounts, "whatsapp", true).target, "explicit true beats the env");
  } finally {
    delete process.env.WHATSAPP_OUTBOUND_ENABLED;
  }
  assert.equal(resolveQueuedChannel(contact, accounts, "whatsapp", false).target, null, "explicit false beats the default");
});
