/**
 * X42.14(c/d) — the batched extraction layer: merged screen+triage per
 * group, batch extraction keyed per message id, singly fallback on any
 * batch failure, long texts never truncated, idempotent evidence signatures.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { evidenceSignature, runExtractionBatch } from "../lib/pipeline/extract";
import { groupsOf } from "../lib/pipeline/extract-batch";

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
      b.range = () => chain(); // pagination is a no-op in the fake — the fake serves the whole table
      const filtered = () => {
        const out = rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          // X42.31: .not(col,"is",null) is the seen-set query — evaluate it
          // honestly or every sender reads as "known" and the screen-skip
          // tests lie
          if (m === "not") return v === null ? r[col] != null : String(r[col]) !== String(v);
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          if (m === "or") {
            const s = String(col);
            const mm = /id\.gt\.([^\s,)]+)/i.exec(s);
            if (mm) { const idx = rows.findIndex((x) => x.id === mm[1]); return rows.indexOf(r) > idx; }
            const hm = /gate_held_until\.lte\.([^\s,)]+)/.exec(s);
            if (hm) { const v2 = (r.triage_labels as { gate_held_until?: string } | null)?.gate_held_until; return v2 == null || v2 <= hm[1]; }
            return true;
          }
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
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert") return Promise.resolve({ data: null, error: null }).then(ok);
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
  // X42.27(a): the model assigns the type — the v0.5 contract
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
  const db = fakeDb({
    messages, extraction_runs: [], evidence: [], vessel_aliases: [], audit_log: [],
    contacts: [{ id: "c-1", tenant_id: "t-1", channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } }],
    contact_suppression: [],
    ...extraTables,
  });
  const raws = Object.fromEntries(messages.map((m) => [m.id, rawMail(`body of ${m.id}`)]));
  const stub = stubModels(handlers, raws);
  return { db, stub };
}

test("X42.14(c/d): one merged screen+triage call per group; extraction keyed per id; evidence + completion land", async () => {
  const { db, stub } = harness(
    [msg("m-1"), msg("m-2")],
    {
      screen_triage_batch: {
        items: [
          { id: "m-1", injection_score: 0.05, labels: ["position_list"], confidence: 0.9 },
          { id: "m-2", injection_score: 0.05, labels: ["chatter"], confidence: 0.9 },
        ],
      },
      shipping_facts_batch: {
        items: [{ id: "m-1", facts: [fact()], contact_channels: [] }],
      },
    },
  );
  const stats = await runExtractionBatch(25, { dbOverride: db.client as never });
  const stCalls = stub.calls.filter((c) => c.schema === "screen_triage_batch");
  assert.equal(stCalls.length, 1, "screen+triage is ONE merged call per group, not two per message");
  assert.ok(stCalls[0].user.includes("m-1") && stCalls[0].user.includes("m-2"), "both messages ride it");
  const xCalls = stub.calls.filter((c) => c.schema === "shipping_facts_batch");
  assert.equal(xCalls.length, 1, "extraction ran only for the actionable message's factType");
  assert.ok(xCalls[0].user.includes("m-1") && !xCalls[0].user.includes("m-2"));
  assert.equal(stats.evidence_written, 1);
  const proc = db.ops.filter((o) => o.table === "messages" && o.op === "update" && (o.payload as { processed_at?: unknown }).processed_at);
  assert.ok(proc.length >= 2, "both messages complete (the chatter row with zero evidence)");
  stub.restore();
});

test("X42.14(c) + X42.31(a-i): a batch failure splits BINARY — one poisoned group never sinks its messages, never straight to singles", async () => {
  let stFails = 0;
  const handlers: Record<string, unknown> = {
    screen_triage_batch: () => { stFails++; return new Response("this is not json", { status: 200 }); },
    injection_screen: { injection_score: 0.05, reasons: [] },
    triage: { labels: ["position_list"], confidence: 0.9 },
    shipping_facts: { facts: [fact()], contact_channels: [] },
  };
  const { db, stub } = harness([msg("m-1"), msg("m-2")], handlers);
  const stats = await runExtractionBatch(25, { dbOverride: db.client as never });
  assert.equal(stFails, 3, "the group fails, then each HALF (size 1) is retried — log2(N) extra calls, never N");
  assert.equal(stats.binary_splits, 1, "the halving is counted");
  assert.equal(stats.evidence_written, 2, "both messages landed through the singly fallback");
  assert.ok(stats.errors.some((e) => e.includes("binary split")), "the split is named");
  assert.ok(stub.calls.some((c) => c.schema === "injection_screen"), "the singly path's own screen call ran");
  stub.restore();
});

test("X42.14(c): a text over the cap takes the singly path whole — never hard-truncated", async () => {
  const longBody = "position line\n".repeat(500);
  const { db, stub } = harness(
    [msg("m-1")],
    {
      screen_triage_batch: { items: [] },
      injection_screen: { injection_score: 0.05, reasons: [] },
      triage: { labels: ["chatter"], confidence: 0.9 },
    },
  );
  // make the raw LONG
  stub.restore();
  const stub2 = stubModels({
    screen_triage_batch: { items: [] },
    injection_screen: { injection_score: 0.05, reasons: [] },
    triage: { labels: ["chatter"], confidence: 0.9 },
  }, { "m-1": rawMail(longBody) });
  await runExtractionBatch(25, { dbOverride: db.client as never });
  assert.ok(stub2.calls.some((c) => c.schema === "injection_screen"), "the long text bypassed the batch for the singly path");
  assert.ok(!stub2.calls.some((c) => c.schema === "screen_triage_batch" && c.user.includes("m-1")), "never batched (a truncation would lose facts)");
  stub2.restore();
});

test("X42.14(c): idempotent evidence signatures — a retry never double-writes a fact", async () => {
  const existing = fact();
  const { db, stub } = harness(
    [msg("m-1")],
    {
      screen_triage_batch: { items: [{ id: "m-1", injection_score: 0.05, labels: ["position_list"], confidence: 0.9 }] },
      shipping_facts_batch: { items: [{ id: "m-1", facts: [fact()], contact_channels: [] }] },
    },
    {
      evidence: [{ id: "ev-0", tenant_id: "t-1", fact_type: "open_tonnage", payload: existing, source_message_id: "m-1", observed_at: "2026-08-04T09:00:00Z", extracted_at: "2026-08-04T10:00:00Z" }],
    },
  );
  const stats = await runExtractionBatch(25, { dbOverride: db.client as never });
  assert.equal(stats.evidence_written, 0, "the signature pre-check saw the landed fact");
  assert.equal(db.tables.evidence.length, 1, "no double-write");
  stub.restore();
});

test("X42.14: evidenceSignature covers the distinguishing fields; groupsOfForTest chunks evenly", () => {
  const a = fact();
  assert.equal(evidenceSignature("open_tonnage", a), evidenceSignature("open_tonnage", { ...a, confidence: 0.4 }));
  assert.notEqual(evidenceSignature("open_tonnage", a), evidenceSignature("cargo_order", a), "fact_type is part of the signature");
  assert.notEqual(evidenceSignature("open_tonnage", a), evidenceSignature("open_tonnage", fact({ dwt: 1000 })));
  assert.deepEqual(groupsOf([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});
