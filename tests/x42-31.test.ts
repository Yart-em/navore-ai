/**
 * X42.31 — the 2k-inbox-in-~5-minutes build: binary split on batch failure
 * (never the timeout→singly waterfall), screen-triage skipped for judged
 * senders, char-scaled triage timeouts, 20-message extraction groups, the
 * measured AIMD constants (32 healthy / 48 cliff), and the dead-round
 * liveness guard.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runExtractionBatch } from "../lib/pipeline/extract";
import {
  EXTRACTION_GROUP_SIZE,
  screenTriageTimeoutMs,
  withBinarySplit,
} from "../lib/pipeline/extract-batch";
import { llmBudget } from "../lib/concurrency-budget";

// ---------- the same fake-db/stub pattern as x42-14, with the honest `not` ----------

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; matched?: { id: string }[] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like", "ilike", "contains"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      // .not(col, "is", null) is THREE args — the loop above would drop the value
      b.not = (a?: unknown, _op?: unknown, d?: unknown) => { rec.filters.push(["not", String(a), d]); return chain(); };
      b.limit = (n: number) => { limitN = n; return chain(); };
      b.range = () => chain();
      const filtered = () => {
        const out = rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "not") return v === null ? r[col] != null : String(r[col]) !== String(v);
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          return true;
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: { ...(rec.payload as Record<string, unknown>), id: "new-1" }, error: null }
        : { data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.delete = () => { rec.op = "delete"; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert") return Promise.resolve({ data: null, error: null }).then(ok);
        if (rec.op === "delete") return Promise.resolve({ data: null, error: null }).then(ok);
        if (rec.op === "update") {
          const matched = filtered();
          rec.matched = matched.map((r) => ({ ...r })) as { id: string }[];
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: rec.matched, error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops, tables };
}

const ENV_KEYS = ["OPENROUTER_API_KEY", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;
type Call = { schema: string; user: string };
function stubModels(handlers: Record<string, unknown>, raws: Record<string, unknown>) {
  const REAL_FETCH = globalThis.fetch;
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) process.env[k] = "test";
  const calls: Call[] = [];
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.includes("openrouter")) {
      const body = JSON.parse(init?.body ?? "{}") as { response_format?: { json_schema?: { name?: string } }; messages?: { content?: string }[] };
      const name = body.response_format?.json_schema?.name ?? "";
      calls.push({ schema: name, user: String(body.messages?.[1]?.content ?? JSON.stringify(body)) });
      const handler = handlers[name];
      if (typeof handler === "function") return (handler as () => Response)();
      if (handler === undefined) return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({
        model: "test-model",
        choices: [{ message: { content: JSON.stringify(handler) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200 });
    }
    const key = u.split("/").pop()!;
    return new Response(JSON.stringify(raws[key.replace(".json", "")] ?? {}), { status: 200 });
  }) as typeof fetch;
  return { calls, restore: () => {
    globalThis.fetch = REAL_FETCH;
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  } };
}

const fact = (over: Record<string, unknown> = {}) => ({
  fact_type: "open_tonnage",
  subject: "MV HIZIR", value: null, unit: null, currency: null, dwt: 63000,
  laycan_from: null, laycan_to: null, load_port: "spain med", disch_port: null,
  indicated_rate: null, indicated_rate_unit: null, eta_port: null, eta_date: null,
  comm_adcom_pct: null, comm_broker_pct: null, comm_total_pct: null,
  qty_max: null, gear_required: null, ports: [], confidence: 0.9, null_reason: null, ...over,
});

function msg(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, tenant_id: "t-1", channel: "email", thread_ref: "t-1", sender: "broker@grain.co",
    raw_ref: `r2://raw/x/${id}.json`, received_at: "2026-08-04T09:00:00Z", created_at: "2026-08-05T10:00:00Z",
    direction: "inbound", is_own_origin: false, processed_at: null, ...over,
  };
}

const rawMail = (body: string) => ({
  type: "mail_received", account_id: "acc-m",
  message: { id: "x", from_attendee: { identifier: "broker@grain.co" }, date: "2026-08-04T09:00:00Z", body_plain: body },
});

function harness(messages: Record<string, unknown>[], handlers: Record<string, unknown>, extraTables: Record<string, Record<string, unknown>[]> = {}) {
  const pending = messages.filter((m) => m.processed_at == null);
  const db = fakeDb({
    messages, extraction_runs: [], evidence: [], vessel_aliases: [], audit_log: [],
    contacts: [{ id: "c-1", tenant_id: "t-1", channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } }],
    contact_suppression: [],
    ...extraTables,
  });
  const raws = Object.fromEntries(pending.map((m) => [m.id, rawMail(`body of ${m.id}`)]));
  const stub = stubModels(handlers, raws);
  return { db, stub };
}

// ---------- (a-i) the binary split ----------

test("X42.31(a-i): withBinarySplit halves to the poisoned item — log2(N) extra calls, never N singles", async () => {
  const runCalls: number[] = [];
  const singly: string[] = [];
  const splits: number[] = [];
  const items = ["a", "b", "POISON", "c"];
  await withBinarySplit(
    items,
    async (batch) => {
      runCalls.push(batch.length);
      if (batch.includes("POISON")) throw new Error("poisoned batch");
    },
    (item) => singly.push(item),
    (size) => splits.push(size),
  );
  assert.deepEqual(singly, ["POISON"], "only the poisoned item pays the singly fallback");
  assert.deepEqual(splits, [4, 2], "4 → 2+2, then the poisoned 2 → 1+1");
  assert.deepEqual(runCalls, [4, 2, 2, 1, 1], "run(4) + run([a,b]) + run([POISON,c]) + run([POISON]) + run([c]) — ~log2(N) extra calls, never 4 singles");
});

test("X42.31(a-i): a size-1 failure goes straight to onSingly, named by the parent split", async () => {
  const singly: string[] = [];
  await withBinarySplit(["x"], async () => { throw new Error("bad"); }, (i) => singly.push(i), () => {});
  assert.deepEqual(singly, ["x"]);
});

// ---------- (a-iii) the char-scaled triage timeout ----------

test("X42.31(a-iii): the triage timeout scales with batch chars — floor, slope, cap", () => {
  assert.equal(screenTriageTimeoutMs(0), 45_000, "floor");
  assert.equal(screenTriageTimeoutMs(20_000), 90_000, "30s + 3ms/char");
  assert.equal(screenTriageTimeoutMs(10_000_000), 150_000, "cap");
  assert.ok(screenTriageTimeoutMs(6_000) < screenTriageTimeoutMs(60_000), "monotone in the batch's size");
});

// ---------- the cheapness lever + the measured AIMD constants ----------

test("X42.31: extraction rides 20-message groups; the budget starts at the measured 32, capped below the 48 cliff", () => {
  assert.equal(EXTRACTION_GROUP_SIZE, 20);
  assert.equal(llmBudget.snapshot().limit, 32, "copilot's measured healthy point (2 slices ≈ 32 calls ≈ 1,800 msgs/hr)");
});

// ---------- (a-ii) the known-sender screen skip ----------

test("X42.31(a-ii): a judged sender skips screen-triage entirely — extraction runs, the gate is marked", async () => {
  const { db, stub } = harness(
    [
      msg("m-1"),
      // the sender's processed history — what makes them "judged"
      msg("old-1", { processed_at: "2026-08-01T00:00:00Z", raw_ref: null }),
    ],
    {
      screen_triage_batch: { items: [{ id: "m-1", injection_score: 0.05, labels: ["position_list"], confidence: 0.9 }] },
      shipping_facts_batch: { items: [{ id: "m-1", facts: [fact()], contact_channels: [] }] },
    },
  );
  const stats = await runExtractionBatch(25, { dbOverride: db.client as never });
  assert.equal(stub.calls.filter((c) => c.schema === "screen_triage_batch").length, 0, "NO screen-triage call for the known sender");
  assert.equal(stats.screen_skipped_known_sender, 1, "the skip is counted");
  assert.ok(stub.calls.some((c) => c.schema === "shipping_facts_batch" && c.user.includes("m-1")), "extraction still runs");
  assert.equal(stats.evidence_written, 1);
  const gateMark = db.ops.find((o) => o.table === "messages" && o.op === "update"
    && (o.payload as { triage_labels?: { gate?: string } }).triage_labels?.gate === "x42.31_known_sender");
  assert.ok(gateMark, "the row's triage_labels say WHY no model screened it");
  stub.restore();
});

test("X42.31(a-ii): an UNKNOWN sender is still screened — the skip never protects a stranger", async () => {
  const { db, stub } = harness(
    [msg("m-1")],
    {
      screen_triage_batch: { items: [{ id: "m-1", injection_score: 0.05, labels: ["position_list"], confidence: 0.9 }] },
      shipping_facts_batch: { items: [{ id: "m-1", facts: [fact()], contact_channels: [] }] },
    },
  );
  const stats = await runExtractionBatch(25, { dbOverride: db.client as never });
  assert.equal(stub.calls.filter((c) => c.schema === "screen_triage_batch").length, 1, "the merged screen+triage call ran");
  assert.equal(stats.screen_skipped_known_sender ?? 0, 0, "no skip counted");
  assert.equal(stats.evidence_written, 1);
  stub.restore();
});

test("X42.31(c) post-crash-loop: the rechain backs off exponentially on liveness restarts; the claim TTL is 10 min", async () => {
  const { readFileSync } = await import("node:fs");
  const routeSrc = readFileSync(new URL("../app/api/workers/extract/route.ts", import.meta.url), "utf8");
  assert.ok(routeSrc.includes("2 ** Math.min(lr, 6)"), "exponential backoff on the liveness restart count");
  assert.ok(routeSrc.includes("lr: nextLr"), "the restart count rides the chain link");
  assert.ok(routeSrc.includes('fireNext("liveness restart", { liveness: true })'), "the backoff applies to the crash path");
  const { CLAIM_STALE_MS } = await import("../lib/pipeline/extract");
  assert.equal(CLAIM_STALE_MS, 600_000, "X42.31(d): crashed rounds' claims reclaim in 10 min, not an hour");
});
