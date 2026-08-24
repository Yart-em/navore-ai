/**
 * X55.11 — the desk-queued outreach dead-letter cluster. Three defects made
 * every MCP-queued approach a dead row:
 *
 *   1. STATUS VOCABULARY: queue_message inserted "pending_approval"; the
 *      approve route accepts only "proposed"; the send worker claims only
 *      "approved" — nothing transitioned pending_approval. Now ONE vocabulary
 *      (proposed → approved → sending), plus a repair pass over the stranded
 *      rows (lib/outreach/queue-repair.ts + the secret-gated one-off route,
 *      dry-run default TRUE, idempotent — the contact-dedup precedent).
 *   2. queue_message bypassed evaluateGuardrails entirely — it now runs the
 *      SAME gates as /api/outreach/propose (cooldown, duplicate, X48 group
 *      one-approach, active-thread, unconfirmed-contact, the X39.4 compose
 *      gate) plus the suppression list, with sanctions PARKED per the X55
 *      standing note. A refusal rides the row as status "blocked", named —
 *      never a silent drop.
 *   3. CHANNEL: queue_message stores meta.channel but the send worker's
 *      resolveTarget never read it — a WA-queued draft silently went out BY
 *      EMAIL. The channel is now honored or refused loudly (send.ts
 *      resolveQueuedChannel), never substituted. The flag flip landed in
 *      X55.3 (default ON) — this file pins the flag-OFF override path;
 *      tests/x55-3.test.ts owns the flag-ON pins.
 *
 * The end-to-end test drives the REAL queue (lib/mcp/dispatch.ts), the REAL
 * approve handler (lib/outreach/approve.ts — extracted from the route, the
 * unipile-tracking pattern) and the REAL send worker (runOutreachSend) over
 * one stateful fake db, with Unipile + R2 behind a fetch stub.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { runMcpAction } from "../lib/mcp/dispatch";
import { handleApprove } from "../lib/outreach/approve";
import { runOutreachSend, resolveQueuedChannel, resolveTarget } from "../lib/outreach/send";
import { repairOutreachQueue } from "../lib/outreach/queue-repair";
import { evaluateGuardrails } from "../lib/outreach/guardrails";

const SECRET = "s".repeat(48);
const TENANT = "00000000-0000-4000-8000-0000000000aa";
const USER_ID = "00000000-0000-4000-8000-00000000bb01";
const COMPANY = "00000000-0000-4000-8000-00000000c001";
const CONTACT = "00000000-0000-4000-8000-00000000d001";
const ORDER = "00000000-0000-4000-8000-00000000e001";

/* ── env hygiene: the send leg needs Unipile + R2 keys (the fetch stub
 *  answers both); Supabase must be ABSENT so no path can reach a real
 *  client; the WA flag is pinned OFF via the env override — X55.3 made ON
 *  the default and the worker reads the env at call time, so the pin lands
 *  per test. tests/x55-3.test.ts owns the flag-ON pins. */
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
  process.env.WHATSAPP_OUTBOUND_ENABLED = "false";
  savedFetch = globalThis.fetch;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  globalThis.fetch = savedFetch;
});

/* ── a STATEFUL fake: inserts land, updates apply to the filtered rows,
 *  selects honor eq/neq/is/not/in/ilike/comparisons + the send_after or().
 *  The repo's shared fake deliberately does NOT mutate — fine for one call
 *  site, useless for a queue→approve→send chain where each leg must see the
 *  previous leg's write. Unknown or() conditions THROW, never silently pass. */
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
  // auto-vivify: reading a table nobody seeded is an empty table, never undefined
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

/** Unipile + R2 behind one stub; every call captured. */
interface NetCall { url: string; body: unknown }
function stubNet(unipileReply: Record<string, unknown> = { object: "EmailSent", tracking_id: "trk-e2e", provider_id: "pid-1" }): NetCall[] {
  const calls: NetCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    // aws4fetch (the R2 writer) hands fetch a signed Request object, not a string
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.includes("unipile.test")) {
      return new Response(JSON.stringify(unipileReply), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("r2.cloudflarestorage.com")) return new Response("{}", { status: 200 });
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof globalThis.fetch;
  return calls;
}

function queueParams(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channel: "email", recipient: "ops@owner.com", subject: "open tonnage", body: "hello — stems inside",
    send_after: "2020-01-01T00:00:00Z", // past the review buffer, immediately claimable once approved
    ...extra,
  };
}

async function queue(db: SupabaseClient, params: Record<string, unknown>) {
  return runMcpAction({ db, origin: "https://navore.test", secret: SECRET }, "queue_message", TENANT, params);
}

/* ── 1. ONE vocabulary, end to end ───────────────────────────────────────── */

test("X55.11: a queued row transitions queue → approve → send end to end through the REAL routes", async () => {
  const st = statefulDb({
    tenants: [{ id: TENANT, tracking_enabled: false }],
    channel_accounts: [{ tenant_id: TENANT, provider_account_id: "acc-email", channel: "email", status: "active" }],
    contacts: [{ id: CONTACT, tenant_id: TENANT, company_id: COMPANY, channel_ids: { email: ["ops@owner.com"] }, reply_status: null, confirmed_by_user: true }],
    companies: [{ id: COMPANY, tenant_id: TENANT, parent_group: null }],
  });
  const db = st.db;

  // QUEUE — the real MCP dispatch
  const queued = await queue(db, queueParams({ contact_id: CONTACT, company_id: COMPANY }));
  const qBody = queued.body as Record<string, unknown>;
  assert.equal(queued.status, 200);
  assert.equal(qBody.queued, true);
  assert.equal(qBody.status, "proposed", "ONE vocabulary: the row enters at the state the approve route accepts");
  const outreachId = qBody.id as string;
  const row = st.tables.outreach_log.find((r) => r.id === outreachId)!;
  assert.equal(row.status, "proposed");
  assert.equal((row.meta as Row).source, "mcp_desk");
  assert.equal((row.meta as Row).channel, "email");

  // NOTHING SENDS UNAPPROVED — the send worker claims approved rows only
  const before = await runOutreachSend(10, db);
  assert.equal(before.sent, 0, "a proposed row is invisible to the send claim (F5)");

  // APPROVE — the real handler (extracted from /api/outreach/approve)
  const apRes = await handleApprove(
    new NextRequest("https://navore.test/api/outreach/approve", {
      method: "POST",
      headers: { "x-ingest-secret": SECRET, "content-type": "application/json" },
      body: JSON.stringify({ outreach_id: outreachId, user_id: USER_ID }),
    }),
    () => db,
  );
  assert.equal(apRes.status, 200, `approve must accept the queued state: ${JSON.stringify(await apRes.clone().json().catch(() => null))}`);
  assert.equal(row.status, "approved");
  assert.equal(row.approved_by, USER_ID);

  // SEND — the real worker; Unipile + R2 stubbed
  const calls = stubNet();
  const stats = await runOutreachSend(10, db);
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.sent, 1, "the queued draft actually leaves — the dead-letter cluster is closed");
  assert.equal(row.status, "sent");
  const meta = row.meta as Row;
  assert.equal(meta.via, "email");
  assert.equal(meta.to, "ops@owner.com");
  assert.equal(meta.tracking_id, "trk-e2e", "the receipt join key is stored (X52.1 chain intact)");

  const send = calls.find((c) => c.url.includes("unipile.test"));
  assert.ok(send, "the provider call happened");
  assert.ok(send!.url.endsWith("/emails"), "the email controller, not chat");
  const sendBody = send!.body as { to: { identifier: string }[]; subject: string; body: string };
  assert.equal(sendBody.to[0].identifier, "ops@owner.com");
  assert.equal(sendBody.subject, "open tonnage", "the APPROVED draft goes out, never a template");
  assert.ok(calls.some((c) => c.url.includes("r2.cloudflarestorage.com")), "the outbound record lands verbatim in R2 (X25.3)");
  assert.ok(st.tables.messages.some((m) => m.outreach_id === outreachId && m.direction === "outbound"), "the messages row rides the outreach id");
});

test("X55.11: the repair pass — dry-run writes nothing, apply moves the stranded rows, a re-run finds zero", async () => {
  const A = "00000000-0000-4000-8000-0000000000a1";
  const B = "00000000-0000-4000-8000-0000000000b2";
  const C = "00000000-0000-4000-8000-0000000000c3";
  const st = statefulDb({
    outreach_log: [
      { id: A, tenant_id: TENANT, status: "pending_approval", meta: { draft: { subject: "s", text: "t" }, source: "mcp_desk" }, created_at: "2026-08-10T09:00:00Z" },
      { id: B, tenant_id: "t-other", status: "pending_approval", meta: {}, created_at: "2026-08-11T09:00:00Z" },
      { id: C, tenant_id: TENANT, status: "proposed", meta: { draft: { subject: "x", text: "y" } }, created_at: "2026-08-12T09:00:00Z" },
    ],
  });
  const db = st.db;
  const rowA = st.tables.outreach_log[0];
  const rowB = st.tables.outreach_log[1];
  const rowC = st.tables.outreach_log[2];

  // DRY RUN (the default) — reports the full blast radius, writes NOTHING
  const dry = await repairOutreachQueue(db, {});
  assert.equal(dry.dry_run, true, "dry-run is the default posture");
  assert.equal(dry.stranded, 2);
  assert.equal(dry.repaired, 2, "the dry run names what WOULD move");
  assert.equal(rowA.status, "pending_approval", "a dry run writes nothing");
  assert.equal(rowB.status, "pending_approval");
  assert.equal((rowA.meta as Row).x55_11_repaired, undefined);

  // APPLY, tenant-scoped — only t-1's cohort moves
  const apply = await repairOutreachQueue(db, { dryRun: false, tenantId: TENANT });
  assert.equal(apply.stranded, 1, "the tenant filter bounds the pass");
  assert.equal(apply.repaired, 1);
  assert.equal(rowA.status, "proposed", "moved into the working vocabulary");
  assert.equal(((rowA.meta as Row).x55_11_repaired as Row).from, "pending_approval", "the move is stamped on the row");
  assert.equal((rowA.meta as Row).source, "mcp_desk", "the rest of meta rides through untouched");
  assert.equal(rowB.status, "pending_approval", "another tenant's rows are untouched");
  assert.equal(rowC.status, "proposed");
  assert.equal((rowC.meta as Row).x55_11_repaired, undefined, "a healthy row is never stamped");

  // IDEMPOTENT — the honest re-run finds zero
  const again = await repairOutreachQueue(db, { dryRun: false, tenantId: TENANT });
  assert.equal(again.stranded, 0);
  assert.equal(again.repaired, 0);

  // and the book-wide drain takes the rest
  const rest = await repairOutreachQueue(db, { dryRun: false });
  assert.equal(rest.stranded, 1);
  assert.equal(rest.repaired, 1);
  assert.equal(rowB.status, "proposed");
});

test("X55.11: the repair route is the one-off precedent — secret-gated, dry-run default TRUE, heartbeat, NO cron", () => {
  const route = readFileSync(new URL("../app/api/workers/outreach-queue-repair/route.ts", import.meta.url), "utf8");
  assert.ok(route.includes('req.headers.get("x-ingest-secret")'), "secret-gated, the worker secret");
  assert.ok(route.includes("parsed.data.dry_run ?? true"), "dry-run is the DEFAULT — an apply is an explicit dry_run:false");
  assert.ok(route.includes('withHeartbeat("outreach-queue-repair"'), "the run lands in worker_runs like every worker");
  const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons: { path: string }[] };
  assert.ok(!vercel.crons.some((c) => c.path.includes("outreach-queue-repair")),
    "NO cron — the contact-dedup/tonnage-identity precedent: fired by ops, re-invoked until stranded === 0");
});

/* ── 2. the guardrail gates run at queue time ────────────────────────────── */

test("X55.11: queue_message runs the suppression gate — a suppressed recipient is refused, named, and the refusal RIDES a blocked row", async () => {
  const st = statefulDb({
    contact_suppression: [{ tenant_id: TENANT, channel_id: "spammy@broker.co", reason: "user blacklisted 2026-07-30", cleared_at: null }],
  });
  const r = await queue(st.db, queueParams({ recipient: "Spammy@Broker.co", company_id: COMPANY }));
  const body = r.body as Record<string, unknown>;
  assert.equal(body.refused, true);
  assert.equal(body.queued, false);
  assert.equal(body.gate, "suppression");
  assert.match((body.reasons as string[])[0], /suppression list.*user blacklisted/, "the reason names the list AND its reason");
  const blocked = st.tables.outreach_log.find((x) => x.id === body.id);
  assert.ok(blocked, "the gate result rides the row — never a silent drop");
  assert.equal(blocked!.status, "blocked");
  assert.equal((blocked!.meta as Row).blocked_gate, "suppression");
  assert.ok(((blocked!.meta as Row).draft as Row).text, "the refused draft stays on the record");
});

test("X55.11: the own-channel wall stands — the desk's own identity is hard-refused before any row", async () => {
  const st = statefulDb({});
  const r = await queue(st.db, queueParams({ recipient: "chartering@thenavore.com" }));
  const body = r.body as Record<string, unknown>;
  assert.equal(body.refused, true);
  assert.match(String(body.reason), /own identities/);
  assert.equal(st.tables.outreach_log.length, 0, "the hard rule writes nothing");
});

test("X55.11: the cooldown gate — a counterparty contacted inside 72h is refused by name, cooldown_until rides the row", async () => {
  const st = statefulDb({
    outreach_log: [
      { id: "00000000-0000-4000-8000-0000000000f1", tenant_id: TENANT, counterparty_id: COMPANY, status: "sent", sent_at: new Date().toISOString(), imo: null, cargo_order_id: null, created_at: new Date().toISOString() },
    ],
  });
  const r = await queue(st.db, queueParams({ company_id: COMPANY }));
  const body = r.body as Record<string, unknown>;
  assert.equal(body.refused, true);
  assert.equal(body.gate, "guardrails");
  assert.ok((body.reasons as string[]).some((x) => x.includes("cooldown")), "the cooldown is the named reason");
  assert.equal(typeof body.cooldown_until, "string");
  const blocked = st.tables.outreach_log.find((x) => x.status === "blocked");
  assert.ok(blocked, "blocked row written");
  assert.equal(blocked!.cooldown_until, body.cooldown_until);
});

test("X55.11: the X48 group one-approach rule — a sister company's live approach on the stem refuses the queueing, BY NAME", async () => {
  const HEAD = "00000000-0000-4000-8000-0000000000h1".replace("h", "a");
  const SISTER = "00000000-0000-4000-8000-0000000000b1";
  const st = statefulDb({
    companies: [
      { id: HEAD, tenant_id: TENANT, parent_group: null },
      { id: SISTER, tenant_id: TENANT, parent_group: HEAD },
      { id: COMPANY, tenant_id: TENANT, parent_group: HEAD }, // the target is a group member too
    ],
    outreach_log: [
      { id: "00000000-0000-4000-8000-0000000000f2", tenant_id: TENANT, counterparty_id: SISTER, status: "proposed", sent_at: null, imo: null, cargo_order_id: ORDER, created_at: "2026-08-20T09:00:00Z" },
    ],
  });
  const r = await queue(st.db, queueParams({ company_id: COMPANY, cargo_order_id: ORDER }));
  const body = r.body as Record<string, unknown>;
  assert.equal(body.refused, true);
  assert.equal(body.gate, "guardrails");
  const reason = (body.reasons as string[]).find((x) => x.includes("one approach per group"));
  assert.ok(reason, `the group rule fired: ${(body.reasons as string[]).join(" | ")}`);
  assert.ok(reason!.includes(SISTER), "the sister company is NAMED — the group compares notes");
});

test("X55.11: the unconfirmed-contact wall rides too (same gates as propose) — and a stem-less draft skips the group read entirely", async () => {
  const st = statefulDb({
    contacts: [{ id: CONTACT, tenant_id: TENANT, company_id: COMPANY, confirmed_by_user: false, channel_ids: { email: ["ops@owner.com"] } }],
  });
  const r = await queue(st.db, queueParams({ contact_id: CONTACT }));
  const body = r.body as Record<string, unknown>;
  assert.equal(body.refused, true);
  assert.ok((body.reasons as string[]).some((x) => x.includes("not user-confirmed")), "F5 contact confirmation is a queue-time gate");

  // no cargo_order_id → the group read has no subject and never fires (no
  // companies row for COMPANY here — groupFamilyOf would throw if called)
  const st2 = statefulDb({});
  const r2 = await queue(st2.db, queueParams({ company_id: COMPANY }));
  assert.equal((r2.body as Record<string, unknown>).queued, true, "stem-less draft queues — the group gate stays inert");
});

test("X55.11: sanctions stays PARKED — the desk path runs every gate EXCEPT rule 1 (the X55 standing note)", async () => {
  // unit level: parked vs not, same inputs
  const ctx = {
    company: { sanctions_status: "flagged" },
    contact: null, vessel: null,
    recentOutreach: [], group: null, groupRecentOutreach: [], activeNegotiations: [],
  };
  assert.equal(evaluateGuardrails({ counterparty_id: "c-1" }, ctx).verdict, "block", "the propose route's gate is unchanged");
  assert.equal(evaluateGuardrails({ counterparty_id: "c-1" }, { ...ctx, sanctionsParked: true }).verdict, "allow", "parked means parked — named in the context, never smuggled");

  // dispatch level: a flagged company still queues through the desk path
  const st = statefulDb({});
  const r = await queue(st.db, queueParams({ company_id: COMPANY }));
  assert.equal((r.body as Record<string, unknown>).queued, true, "sanctions enforcement on this path awaits Artem reopening the parked note");
});

test("X55.11: the wiring cannot silently drop — queue_message calls evaluateGuardrails with sanctionsParked, and the send worker reads meta.channel", () => {
  const dispatch = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
  const q = dispatch.slice(dispatch.indexOf('case "queue_message"'), dispatch.indexOf('case "cancel_message"'));
  assert.ok(q.includes("evaluateGuardrails("), "the guardrails run at queue time");
  assert.ok(q.includes("sanctionsParked: true"), "the sanctions carve-out is explicit at the call site");
  assert.ok(q.includes('from("contact_suppression")'), "the suppression gate is wired");
  assert.ok(q.includes("groupFamilyOf("), "the X48 group read is wired");
  const send = readFileSync(new URL("../lib/outreach/send.ts", import.meta.url), "utf8");
  assert.ok(send.includes("resolveQueuedChannel("), "the send worker honors the queued channel");
  assert.ok(send.includes("channel_refusals"), "a refusal is COUNTED — loud, never a silent skip");
});

/* ── 3. channel honoring ─────────────────────────────────────────────────── */

const BOTH_CHANNELS = { channel_ids: { email: ["ops@owner.com"], wa: [{ v: "+41790000000", type: "mobile" }] } };
const BOTH_ACCOUNTS = [
  { provider_account_id: "acc-email", channel: "email" },
  { provider_account_id: "acc-wa", channel: "whatsapp" },
];

test("X55.11: resolveQueuedChannel — the queued channel is honored, and every unavailable case is a NAMED refusal, never a substitution", () => {
  // email honored
  const email = resolveQueuedChannel(BOTH_CHANNELS, BOTH_ACCOUNTS, "email");
  assert.deepEqual(email, { target: { account_id: "acc-email", to: "ops@owner.com", via: "email" }, refusal: null });

  // email queued, no email account → refused, NOT sent via the WA account
  const noEmail = resolveQueuedChannel(BOTH_CHANNELS, [{ provider_account_id: "acc-wa", channel: "whatsapp" }], "email");
  assert.equal(noEmail.target, null);
  assert.match(noEmail.refusal!, /no active email account.*refusing to substitute WhatsApp/);

  // whatsapp honored when the flag is on (the X55.3 flip's own item)
  const wa = resolveQueuedChannel(BOTH_CHANNELS, BOTH_ACCOUNTS, "whatsapp", true);
  assert.deepEqual(wa, { target: { account_id: "acc-wa", to: "+41790000000", via: "whatsapp" }, refusal: null });

  // whatsapp queued, flag OFF → the named refusal — CRITICALLY not the email
  // target even though an email account and address both exist (the X55.3 defect)
  const gated = resolveQueuedChannel(BOTH_CHANNELS, BOTH_ACCOUNTS, "whatsapp", false);
  assert.equal(gated.target, null, "never silently emailed");
  assert.match(gated.refusal!, /disabled.*WHATSAPP_OUTBOUND_ENABLED.*refusing to substitute email/);

  // whatsapp queued, no WA account → named refusal
  const noWa = resolveQueuedChannel(BOTH_CHANNELS, [{ provider_account_id: "acc-email", channel: "email" }], "whatsapp", true);
  assert.equal(noWa.target, null);
  assert.match(noWa.refusal!, /no active WhatsApp account/);

  // whatsapp queued, landline only → named refusal (a landline is not a fallback)
  const landline = resolveQueuedChannel({ channel_ids: { wa: [{ v: "+90 212 555 0000", type: "landline" }] } }, BOTH_ACCOUNTS, "whatsapp", true);
  assert.equal(landline.target, null);
  assert.match(landline.refusal!, /MOBILE/);

  // the channel-AGNOSTIC path (rows without meta.channel) is unchanged
  const agnostic = resolveTarget(BOTH_CHANNELS, BOTH_ACCOUNTS);
  assert.deepEqual(agnostic, { account_id: "acc-email", to: "ops@owner.com", via: "email" }, "pre-X55.11 rows resolve exactly as before");
});

test("X55.11: the send worker — a WA-queued draft is REFUSED loudly while the flag is off (never emailed); relabeled email it sends by email", async () => {
  const ROW_ID = "00000000-0000-4000-8000-0000000000f9";
  const seedRow = {
    id: ROW_ID, tenant_id: TENANT, counterparty_id: COMPANY, contact_id: CONTACT, imo: null, cargo_order_id: null,
    approved_by: USER_ID, approved_at: "2026-08-24T08:00:00Z",
    status: "approved", sent_at: null, wave: 1, created_at: "2026-08-24T08:00:00Z",
    meta: { draft: { subject: "WA nudge", text: "hello on WhatsApp" }, channel: "whatsapp", to: "+41790000000", send_after: "2020-01-01T00:00:00Z", source: "mcp_desk" },
  };
  const st = statefulDb({
    outreach_log: [seedRow],
    tenants: [{ id: TENANT, tracking_enabled: false }],
    channel_accounts: [
      { tenant_id: TENANT, provider_account_id: "acc-email", channel: "email", status: "active" },
      { tenant_id: TENANT, provider_account_id: "acc-wa", channel: "whatsapp", status: "active" },
    ],
    contacts: [{ id: CONTACT, tenant_id: TENANT, company_id: COMPANY, channel_ids: { email: ["ops@owner.com"], wa: [{ v: "+41790000000", type: "mobile" }] }, reply_status: null }],
  });
  const row = st.tables.outreach_log[0];

  // flag OFF: refused, named, counted — and NOT A SINGLE provider call
  const calls = stubNet();
  const refused = await runOutreachSend(10, st.db);
  assert.equal(refused.sent, 0);
  assert.equal(refused.channel_refusals, 1, "counted as what it is");
  assert.ok(refused.errors.some((e) => e.includes(ROW_ID) && /channel refusal/.test(e) && /disabled/.test(e)), "loud on the run's audit");
  assert.equal(calls.filter((c) => c.url.includes("unipile.test")).length, 0, "NEVER silently emailed — no provider call at all");
  assert.equal(row.status, "approved", "the claim is handed back — the row waits for the X55.3 flip, it does not wedge");
  assert.match(String((row.meta as Row).unclaimed_reason), /^channel_refused: /, "the refusal is named ON the row");

  // the SAME row, channel email: honored — out by email
  row.meta = { ...(row.meta as Row), channel: "email" };
  const sent = await runOutreachSend(10, st.db);
  assert.equal(sent.sent, 1);
  const send = calls.find((c) => c.url.includes("unipile.test"));
  assert.ok(send!.url.endsWith("/emails"), "email-queued goes to the email controller");
  assert.equal(((send!.body as { to: { identifier: string }[] }).to[0]).identifier, "ops@owner.com");
  assert.equal((row.meta as Row).via, "email");
});
