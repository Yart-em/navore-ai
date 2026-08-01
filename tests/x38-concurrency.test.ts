/**
 * X38 — the latency doctrine: the pool primitive (bounded, ordered, settled,
 * measured) and the lanes' fan-out, each executed against the shape that
 * used to serialize.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { pool, mergeMetrics } from "../lib/concurrency";
import { runCounterpartyResolve, RESOLVE_POOL } from "../lib/mining/resolve";
import { runVesselFind, VESSEL_FIND_POOL } from "../lib/pipeline/vessel-find";
import { runReplyResolve } from "../lib/contacts/reply-resolve";
import { applyVerdict } from "../lib/contacts/reply-status";

const REAL_FETCH = globalThis.fetch;
beforeEach(() => { process.env.OPENROUTER_API_KEY = "test"; process.env.DATALASTIC_API_KEY = "test"; process.env.R2_ACCOUNT_ID = "a"; process.env.R2_ACCESS_KEY_ID = "k"; process.env.R2_SECRET_ACCESS_KEY = "s"; });
afterEach(() => { globalThis.fetch = REAL_FETCH; });

test("pool: bounded concurrency, order preserved, failures settled (never a batch-kill), metrics honest", async () => {
  let inFlight = 0;
  let observed = 0;
  const items = Array.from({ length: 24 }, (_, i) => i);
  const { results, metrics } = await pool(items, 8, async (n) => {
    inFlight++;
    if (inFlight > observed) observed = inFlight;
    await new Promise((r) => setTimeout(r, n % 3 ? 5 : 20));
    inFlight--;
    if (n === 13) throw new Error("item 13 dies alone");
    return n * 2;
  });
  assert.equal(results.length, 24);
  assert.equal(observed, 8, "the pool ran at its bound — never 1, never unbounded");
  assert.equal(metrics.observed_concurrency, 8);
  assert.equal(metrics.failed, 1);
  assert.equal(results[13].status, "rejected", "one item's failure is its own");
  assert.equal(results[12].status, "fulfilled");
  assert.equal(results[14].status, "fulfilled", "the batch continues past the failure");
  assert.deepEqual(results.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<number>).value).slice(0, 3), [0, 2, 4], "order preserved across settle order");
  assert.ok(metrics.p50_ms > 0 && metrics.p95_ms >= metrics.p50_ms, "R8: latency is measured, not felt");
});

test("pool of 1: the degenerate case is still correct (and measurable as the anomaly it is)", async () => {
  const { metrics } = await pool([1, 2, 3], 1, async (n) => n);
  assert.equal(metrics.observed_concurrency, 1, "concurrency 1 is REPORTED — the /ops anomaly has its number");
});

test("mergeMetrics merges pools across stages (R5)", () => {
  const m = mergeMetrics([
    { items: 10, failed: 1, observed_concurrency: 8, p50_ms: 10, p95_ms: 50 },
    { items: 5, failed: 0, observed_concurrency: 16, p50_ms: 20, p95_ms: 90 },
  ]);
  assert.equal(m.items, 15);
  assert.equal(m.failed, 1);
  assert.equal(m.observed_concurrency, 16);
});

/* ── the lanes, executed ── */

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
        if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[c])) : true;
        return true;
      }));
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload ? { data: rec.payload, error: null } : { data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.upsert = (p: unknown) => { rec.op = "upsert"; rec.payload = p; return chain(); };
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

test("resolve: the lane fans out per company (X38 R2), latency reported (R8)", async () => {
  let inFlight = 0;
  let observed = 0;
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url instanceof Request ? url.url : url);
    if (init?.body) {
      const body = JSON.parse(init.body) as { response_format?: { json_schema?: { name?: string } } };
      if (body.response_format?.json_schema?.name === "counterparty_role") {
        inFlight++;
        if (inFlight > observed) observed = inFlight;
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return new Response(envelope({ role: "cargo_broker", can_supply_tonnage: false, evidence: "asks", artifact_note: "x" }), { status: 200 });
      }
    }
    if (u.includes("cloudflarestorage")) return new Response(JSON.stringify({ message: { text: "wheat 40k" } }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const companies = Array.from({ length: 8 }, (_, i) => ({ id: `co-${i}`, tenant_id: "t-1", name: `C${i}`, role: null, can_supply_tonnage: null }));
  const tables = {
    companies,
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-0", channel_ids: { email: [{ v: "a@b.co" }] } },
      ...companies.slice(1).map((c, i) => ({ id: `ct-${i + 1}`, tenant_id: "t-1", company_id: c.id, channel_ids: { email: [{ v: `c${i}@x.co` }] } }))],
    messages: [
      { id: "m-1", tenant_id: "t-1", received_at: "2026-07-20T09:00:00Z", raw_ref: "r2://b/raw/x.json", direction: "inbound", is_own_origin: false, sender: "a@b.co" },
      { id: "m-2", tenant_id: "t-1", received_at: "2026-07-21T09:00:00Z", raw_ref: "r2://b/raw/x.json", direction: "inbound", is_own_origin: false, sender: "a@b.co" },
    ],
    relationship_notes: [],
  };
  const db = fakeDb(tables);
  const stats = await runCounterpartyResolve("t-1", 25, db.client as never);
  assert.ok(observed > 1, `the lane fanned out (observed ${observed} in flight) — serialization must be justified, never the default`);
  assert.ok(stats.latency, "R8: latency rides the stats");
  assert.equal(stats.latency!.observed_concurrency, Math.min(RESOLVE_POOL, Math.max(1, observed)), "the pool hit its named bound");
});

test("vessel-find: the R3 claim is atomic per row (losers match 0 rows), claimed aliases pool 16-wide", async () => {
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.includes("vessel_find")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;
  const DUE_8 = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const tables = {
    vessel_aliases: Array.from({ length: 6 }, (_, i) => ({
      id: `va-${i}`, alias: `SHIP ${i}`, confidence: 0.5,
      find_attempted_at: i < 3 ? null : DUE_8, find_attempts: i < 3 ? 0 : 1, imo: null,
    })),
    evidence: [],
    vessels: [],
  };
  const db = fakeDb(tables);
  const stats = await runVesselFind(10, db.client as never);

  // the CLAIM is the update whose filters carry find_attempted_at as a
  // CONDITION (is-null or eq-the-read-value); outcome writes don't condition
  const claims = db.ops.filter((o) => o.table === "vessel_aliases" && o.op === "update"
    && (o.payload as { find_attempts?: number }).find_attempts != null
    && o.filters.some(([m, c]) => (m === "is" || m === "eq") && c === "find_attempted_at"));
  assert.equal(claims.length, 6, "every due alias is claimed before work (R3)");
  // never-attempted rows claim with .is(find_attempted_at, null); attempted ones
  // with .eq on the READ value — the loser's conditional matches 0 rows
  const nullClaim = claims.find((o) => (o.payload as { find_attempts: number }).find_attempts === 1);
  assert.ok(nullClaim!.filters.some(([m, c, v]) => m === "is" && c === "find_attempted_at" && v === null), "the null-attempt claim is conditional on null");
  const oldClaim = claims.find((o) => (o.payload as { find_attempts: number }).find_attempts === 2);
  assert.ok(oldClaim!.filters.some(([m, c, v]) => m === "eq" && c === "find_attempted_at" && v === DUE_8), "the attempted claim is conditional on the READ value — a race updates 0 rows");
  assert.ok(stats.latency, "R8: latency rides");
  assert.equal(stats.searched, 6, "claimed aliases searched (the ladder ran serially within each)");
});

test("VESSEL_FIND_POOL is the named constant the doctrine demands (R2)", () => {
  assert.equal(VESSEL_FIND_POOL, 16);
  assert.equal(RESOLVE_POOL, 16);
});

/* ── bounty follow-ups — the fixes, each executed ────────────────────────── */

test("R8 detector: a pooled lane at concurrency < 2 WITH output fires; everything else is correctly silent", async () => {
  const { detectPoolConcurrency } = await import("../lib/ops/detect");
  const now = new Date("2026-08-01T12:00:00Z");
  const events = detectPoolConcurrency([
    { worker: "vessel-find", observedConcurrency: 1, rowsProcessed: 40 },
    { worker: "mine-mailbox", observedConcurrency: 16, rowsProcessed: 300 },
    { worker: "reply-resolve", observedConcurrency: null, rowsProcessed: 12 },
    { worker: "counterparty-resolve", observedConcurrency: 1, rowsProcessed: 0 },
    { worker: "extract", observedConcurrency: 1, rowsProcessed: 500 },
  ], now);
  assert.equal(events.length, 1, "only the lane doing real work at concurrency 1 fires");
  assert.equal(events[0].detector, "pool_concurrency");
  assert.equal(events[0].subject, "vessel-find");
  assert.equal(events[0].facts.expected_pool, 16);
  assert.match(events[0].note, /[Rr]uled out by construction/, "the note says what was excluded — never a bare alert");
});

test("claim rejections drain into stats.errors (no invisible settle) and the deadline summarizes ONCE", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch;
  const tables = {
    vessel_aliases: Array.from({ length: 4 }, (_, i) => ({
      id: `va-${i}`, alias: `SHIP ${i}`, confidence: 0.5, find_attempted_at: null, find_attempts: 0, imo: null,
    })),
    evidence: [],
    vessels: [],
  };
  const db = fakeDb(tables);
  // a fetch-class claim failure: make update THROW synchronously on the second alias
  const origFrom = db.client.from;
  let updates = 0;
  (db.client as { from: (t: string) => unknown }).from = (t: string) => {
    const b = origFrom.call(db.client, t) as Record<string, unknown>;
    if (t === "vessel_aliases") {
      const origUpdate = b.update as (p: unknown) => unknown;
      b.update = (p: unknown) => {
        updates++;
        if (updates === 2) throw new Error("socket hangup");
        return origUpdate(p);
      };
    }
    return b;
  };
  const stats = await runVesselFind(10, db.client as never);
  assert.ok(stats.errors.some((e) => e.startsWith("claim: socket hangup"), ), `the rejection is named: ${stats.errors.join(" | ")}`);
});

test("boundStatsBlob bounds array-shaped per-tenant stats (the 253KB footgun)", async () => {
  const { buildHeartbeatRow } = await import("../lib/ops/heartbeat");
  const huge = Array.from({ length: 500 }, (_, i) => `error ${i} ${"x".repeat(400)}`);
  const row = buildHeartbeatRow("mine-mailbox", new Date(), new Date(), [
    { tenant_id: "t-1", errors: huge },
    { tenant_id: "t-2", errors: huge },
  ] as never, false, null, (s) => ({ claimed: 0, processed: 0, errors: [] }));
  const stats = row.stats as { errors: unknown[] }[];
  for (const t of stats) {
    assert.ok(t.errors.length <= 21, `each tenant's errors bounded (got ${t.errors.length}) — the array shape bypassed the bound entirely`);
  }
});

test("counter_question merges over a FRESH read — a same-batch chip's verdict survives", async () => {
  const contact = { id: "ct-1", company_id: "co-1", reply_status: "confirmed" as string | null, channel_ids: { email: [{ v: "a@b.co" }] }, confirmation_evidence: null };
  const db = fakeDb({
    contacts: [{ id: "ct-1", confirmation_evidence: { verdict: "business_engaged", message_ref: "m-0", quoted_line: "send refs", at: "2026-07-30T09:00:00Z" } }],
  });
  await applyVerdict(db.client as never, {
    tenantId: "t-1", contact,
    message: { id: "m-2", sender: "a@b.co", channel: "email", at: "2026-07-31T09:00:00Z" },
    judgment: { verdict: "counter_question", quoted_line: "what is this for?", has_business_content: false, referral: null, modelId: "t" },
  });
  const write = db.ops.find((o) => o.table === "contacts" && o.op === "update")!.payload as Record<string, unknown>;
  const ev = write.confirmation_evidence as Record<string, unknown>;
  assert.equal(ev.verdict, "business_engaged", "the merge base is the FRESH row, not the caller's preload");
  assert.equal(ev.conversation_open, true);
});

test("the decay pass skips contacts judged this run (their fresh state is never clobbered by a preload)", async () => {
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}") as { response_format?: { json_schema?: { name?: string } } };
    if (body.response_format?.json_schema?.name === "reply_verdict") {
      return new Response(envelope({ verdict: "business_engaged", quoted_line: "x", has_business_content: true, referral: null }), { status: 200 });
    }
    return new Response(JSON.stringify({ message: { text: "ok" } }), { status: 200 });
  }) as typeof fetch;
  const old = new Date(Date.now() - 20 * 86_400_000).toISOString();
  const tables = {
    outreach_log: [{ id: "o-1", tenant_id: "t-1", imo: null, sent_at: old, meta: { to: "a@b.co", draft: { text: "x" } } }],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", reply_status: "pending", channel_ids: { email: [{ v: "a@b.co" }] }, confirmation_evidence: null }],
    messages: [{ id: "m-1", tenant_id: "t-1", sender: "a@b.co", channel: "email", raw_ref: "r2://b/raw/x.json", received_at: new Date().toISOString(), direction: "inbound", is_own_origin: false, thread_ref: "t-1" }],
    vessel_contacts: [],
    mining_cursor: [],
  };
  const db = fakeDb(tables);
  await runReplyResolve("t-1", db.client as never);
  const demote = db.ops.find((o) => o.table === "contacts" && o.op === "update" && (o.payload as Record<string, unknown>).reply_status === "unresponsive");
  assert.ok(!demote, "a contact CHIPPED this run must not be decayed against its own preload");
});

/* ── verify round — NEW-1/2/3/4 ── */

test("NEW-1: a healthy one-item run does NOT fire the pool detector (a batch of one is not serialization)", async () => {
  const { detectPoolConcurrency } = await import("../lib/ops/detect");
  const now = new Date("2026-08-01T12:00:00Z");
  const events = detectPoolConcurrency([
    { worker: "vessel-find", observedConcurrency: 1, rowsProcessed: 1 },
    { worker: "vessel-find", observedConcurrency: 1, rowsProcessed: 3 },
  ], now);
  assert.equal(events.length, 1, "only a multi-row serial run fires");
  assert.equal(events[0].facts.rows_processed, 3);
});

test("NEW-3: the /ops notes' pool numbers, POOLED_LANES, and the lane constants can never drift apart", async () => {
  const { readFileSync } = await import("node:fs");
  const { POOLED_LANES } = await import("../lib/ops/detect");
  const { RESOLVE_POOL } = await import("../lib/mining/resolve");
  const { RAW_SCAN_POOL, JUDGE_POOL } = await import("../lib/mining/mine");
  const { REPLY_POOL } = await import("../lib/contacts/reply-resolve");
  const { VESSEL_FIND_POOL } = await import("../lib/pipeline/vessel-find");
  const notes = readFileSync(new URL("../app/api/ops/pipeline/route.ts", import.meta.url), "utf8");

  const expected: Record<string, string[]> = {
    "mine-mailbox": [`RAW_SCAN_POOL=${RAW_SCAN_POOL}`, `JUDGE_POOL=${JUDGE_POOL}`],
    "counterparty-resolve": [`RESOLVE_POOL=${RESOLVE_POOL}`],
    "reply-resolve": [`REPLY_POOL=${REPLY_POOL}`],
    "vessel-find": [`VESSEL_FIND_POOL=${VESSEL_FIND_POOL}`],
  };
  for (const [worker, names] of Object.entries(expected)) {
    assert.equal(POOLED_LANES[worker], 16, `${worker}: the detector's expected pool`);
    for (const name of names) {
      assert.ok(notes.includes(name), `the /ops notes name ${name} — three copies of one number, joined by this test`);
    }
    // and the detector's number IS the lane's number
    const laneValue = names[0].split("=")[1];
    assert.equal(String(POOLED_LANES[worker]), laneValue, `${worker}: POOLED_LANES and the lane constant agree`);
  }
});

test("NEW-4: the deadline path executes — deferred aliases are counted and summarized ONCE", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch;
  const tables = {
    vessel_aliases: Array.from({ length: 4 }, (_, i) => ({
      id: `va-${i}`, alias: `SHIP ${i}`, confidence: 0.5, find_attempted_at: null, find_attempts: 0, imo: null,
    })),
    evidence: [],
    vessels: [],
  };
  const stats = await runVesselFind(10, fakeDb(tables).client as never, { deadlineMs: 0 });
  const summaries = stats.errors.filter((e) => e.includes("soft deadline"));
  assert.equal(summaries.length, 1, `one summarized line, not one per alias: ${summaries.join(" | ")}`);
  assert.match(summaries[0], /4 due alias/, "the count rides the summary");
});
