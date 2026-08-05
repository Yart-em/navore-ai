/**
 * X42 — position & order resolution: declared-window validity (X42.3/X42.4),
 * ETA as a standard fact class (X42.2), fresh-order materialization with the
 * ≤10-day write gate and X42.1 newest-wins dedup (X42.8), and the 0085
 * migration's read-path enforcement pins.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { facetValidUntil, X42_STALE_GRACE_DAYS } from "../lib/pipeline/resolve";
import { ExtractionResultSchema, mergeFacts } from "../lib/pipeline/extract";
import { freshOrderKey, materializeFreshOrders, type FreshOrderStats } from "../lib/mining/fresh-orders";
import { runGraphUpdate } from "../lib/mining/graph";

const DAY = 86_400_000;
const NOW = new Date("2026-08-05T12:00:00Z");

// ── X42.3/X42.4 — the validity window ──

test("X42.3/X42.4: valid_until is the max declared window end + 3 days", () => {
  const members = [
    { payload: { laycan_to: "2026-08-20" } },
    { payload: { laycan_to: "2026-08-15" } },   // older window never wins
    { payload: { laycan_to: null } },
  ];
  assert.equal(
    facetValidUntil(members),
    new Date(Date.parse("2026-08-20") + X42_STALE_GRACE_DAYS * DAY).toISOString(),
  );
  // an ETA date is a window end too (X42.2's fact class feeds X42.3)
  assert.equal(
    facetValidUntil([{ payload: { eta_date: "2026-08-22", laycan_to: "2026-08-15" } }]),
    new Date(Date.parse("2026-08-22") + X42_STALE_GRACE_DAYS * DAY).toISOString(),
  );
});

test("X42.4: no parseable end date → NULL (decay per volatility classes, never expire early)", () => {
  assert.equal(facetValidUntil([{ payload: { laycan_to: null } }]), null);
  assert.equal(facetValidUntil([{ payload: {} }]), null);
  assert.equal(facetValidUntil([{ payload: { laycan_to: "not-a-date", eta_date: 42 } }]), null);
});

// ── X42.2 — ETA in the extraction contract ──

test("X42.2: the fact schema carries eta_port/eta_date, additive — pre-X42 payloads still parse", () => {
  const withEta = {
    facts: [{
      subject: "MV ALPHA", value: null, unit: null, currency: null, dwt: 56000,
      laycan_from: null, laycan_to: null, load_port: "marmara", disch_port: null,
      indicated_rate: null, indicated_rate_unit: null,
      eta_port: "kozmino", eta_date: "2026-08-18",
      confidence: 0.8, null_reason: null,
    }],
  };
  assert.equal(ExtractionResultSchema.parse(withEta).facts[0].eta_date, "2026-08-18");

  const legacy = { facts: [{
    subject: "MV ALPHA", value: null, unit: null, currency: null, dwt: null,
    laycan_from: null, laycan_to: null, load_port: "santos", disch_port: null,
    confidence: 0.7, null_reason: null,
  }] };
  const parsed = ExtractionResultSchema.parse(legacy).facts[0];
  assert.equal(parsed.eta_port, null, "absent fields default null — stored evidence stays parseable");
  assert.equal(parsed.indicated_rate, null);

  // mergeFacts: two ETAs are different facts; identical ones collapse
  const a = { subject: "MV A", eta_port: "kozmino", eta_date: "2026-08-18", confidence: 0.7 };
  const b = { subject: "MV A", eta_port: "kozmino", eta_date: "2026-08-19", confidence: 0.9 };
  assert.equal(mergeFacts([[a, b]]).length, 2, "distinct ETAs never merge");
  assert.equal(mergeFacts([[a], [{ ...a, confidence: 0.95 }]]).length, 1);
  assert.equal(mergeFacts([[a], [{ ...a, confidence: 0.95 }]])[0].confidence, 0.95, "the highest-confidence copy survives");
});

// ── X42.8 fresh orders ──

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; matched?: { id: string }[] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>, opts: { uniqueOn?: Record<string, string> } = {}) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.limit = (n: number) => { limitN = n; return chain(); };
      const filtered = () => {
        const out = rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") {
            const arrow = /^(\w+)->>(\w+)$/.exec(col);
            if (arrow) return String((r[arrow[1]] as Record<string, unknown>)?.[arrow[2]]) === String(v);
            return String(r[col]) === String(v);
          }
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          if (m === "gt") return String(r[col] ?? "") > String(v);
          if (m === "gte") return String(r[col] ?? "") >= String(v);
          if (m === "or") {
            const mm = /id\.gt\.([^\s,)]+)/i.exec(String(col));
            if (!mm) return true;
            const idx = rows.findIndex((x) => x.id === mm[1]);
            return rows.indexOf(r) > idx;
          }
          return true;
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: { ...(rec.payload as Record<string, unknown>), id: "new-1" }, error: null }
        : { data: filtered()[0] ?? null, error: null });
      const insertError = (p: unknown) => {
        const uk = opts.uniqueOn?.[table];
        if (uk && rows.some((r) => String(r[uk]) === String((p as Record<string, unknown>)[uk]))) return { message: "dup", code: "23505" };
        return null;
      };
      b.insert = (p: unknown) => {
        rec.op = "insert"; rec.payload = p;
        const err = insertError(p);
        (rec as Op & { insertError?: unknown }).insertError = err;
        if (!err) rows.push(p as never);
        return chain();
      };
      b.upsert = (p: unknown) => {
        rec.op = "upsert"; rec.payload = p;
        const row = p as Record<string, unknown>;
        const ix = rows.findIndex((r) => r.tenant_id === row.tenant_id);
        if (ix >= 0) rows[ix] = { ...rows[ix], ...row };
        else rows.push(row as never);
        return chain();
      };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert") return Promise.resolve({ data: null, error: (rec as Op & { insertError?: unknown }).insertError ?? null }).then(ok);
        if (rec.op === "upsert") return Promise.resolve({ data: null, error: null }).then(ok);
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

const cargoEv = (id: string, observedAt: string, over: Record<string, unknown> = {}) => ({
  id, tenant_id: "t-1", fact_type: "cargo_order",
  payload: { subject: "wheat 30,000 mt", value: 30000, unit: "mt", load_port: "reni", disch_port: "alexandria", laycan_from: "2026-08-10", laycan_to: "2026-08-15", ...(over.payload ?? {}) },
  observed_at: observedAt, source_message_id: `msg-${id}`, ...over,
});

const foStats = (): FreshOrderStats => ({ fresh_orders_written: 0, fresh_orders_refreshed: 0, fresh_orders_skipped_stale: 0 });
const senders = new Map([["msg-ev-1", { sender: "charterer@cargo.co", channel: "email", received_at: "2026-08-04T09:00:00Z" }]]);

test("X42.5 at write time: a >10-day-old circular never materializes an order (it still maps the graph)", async () => {
  const db = fakeDb({ cargo_orders: [] });
  const stats = foStats();
  await materializeFreshOrders(db.client as never, "t-1",
    [cargoEv("ev-1", "2026-07-20T09:00:00Z")], senders as never, stats, { now: () => NOW });
  assert.equal(stats.fresh_orders_skipped_stale, 1);
  assert.equal(stats.fresh_orders_written, 0);
  assert.equal(db.tables.cargo_orders.length, 0);
});

test("X42.8: a fresh cargo_order evidence row lands as cargo_orders 'heard' — free-text ports ride terms, never a guessed code", async () => {
  const db = fakeDb({ cargo_orders: [] });
  const stats = foStats();
  await materializeFreshOrders(db.client as never, "t-1",
    [cargoEv("ev-1", "2026-08-04T09:00:00Z")], senders as never, stats, { now: () => NOW });
  assert.equal(stats.fresh_orders_written, 1);
  const row = db.tables.cargo_orders[0];
  assert.equal(row.status, "heard");
  assert.equal(row.stem_qty, 30000);
  assert.equal(row.laycan_from, "2026-08-10");
  assert.equal(row.load_port, null, "the columns are FK'd to ports — free text rides terms (x36 convention)");
  const terms = row.terms as Record<string, unknown>;
  assert.equal(terms.load_text, "reni");
  assert.equal(terms.source, "desk_evidence");
  assert.equal(terms.heard_at, "2026-08-04T09:00:00Z");
  assert.equal(terms.account, "charterer@cargo.co");
  assert.ok(typeof terms.dedup_key === "string" && (terms.dedup_key as string).length === 24);
});

test("X42.1 newest-wins: a re-hearing UPDATES; an older hearing never overwrites; another counterparty is a distinct row", async () => {
  const db = fakeDb({ cargo_orders: [] });
  const stats = foStats();
  const first = cargoEv("ev-1", "2026-08-02T09:00:00Z");
  const newer = cargoEv("ev-2", "2026-08-04T09:00:00Z", { source_message_id: "msg-ev-1" });
  const older = cargoEv("ev-3", "2026-08-01T09:00:00Z", { source_message_id: "msg-ev-1" });
  await materializeFreshOrders(db.client as never, "t-1", [first, newer, older], senders as never, stats, { now: () => NOW });
  assert.equal(stats.fresh_orders_written, 1);
  assert.equal(stats.fresh_orders_refreshed, 1, "the newer hearing updates the row");
  assert.equal(db.tables.cargo_orders.length, 1);
  assert.equal((db.tables.cargo_orders[0].terms as Record<string, unknown>).heard_at, "2026-08-04T09:00:00Z", "newest state stands");

  // same stem from a DIFFERENT counterparty — a distinct hearing
  const other = cargoEv("ev-4", "2026-08-04T10:00:00Z", { source_message_id: "msg-other" });
  const otherSenders = new Map([["msg-other", { sender: "agent@port.ua", channel: "email", received_at: "2026-08-04T10:00:00Z" }]]);
  await materializeFreshOrders(db.client as never, "t-1", [other], otherSenders as never, stats, { now: () => NOW });
  assert.equal(db.tables.cargo_orders.length, 2, "the (…, account) key distinguishes hearings");

  // the key itself: same stem+sender collapses, sender/cargo/route changes don't
  assert.equal(freshOrderKey(cargoEv("x", "2026-08-04T00:00:00Z"), "A@B.CO"), freshOrderKey(cargoEv("y", "2026-08-03T00:00:00Z"), "a@b.co"));
  assert.notEqual(freshOrderKey(cargoEv("x", "2026-08-04T00:00:00Z"), "a@b.co"), freshOrderKey(cargoEv("x", "2026-08-04T00:00:00Z"), "c@d.co"));
});

test("X42.8 in graph-update: cargo_order evidence in the page materializes inside the same pass", async () => {
  const db = fakeDb({
    evidence: [cargoEv("ev-1", "2026-08-04T09:00:00Z", { extracted_at: "2026-08-04T10:00:00Z", imo: null, logical_source_id: null })],
    messages: [{ id: "msg-ev-1", tenant_id: "t-1", sender: "charterer@cargo.co", channel: "email", is_own_origin: false, received_at: "2026-08-04T09:00:00Z" }],
    contacts: [{ id: "c-1", tenant_id: "t-1", company_id: null, channel_ids: { email: [{ v: "charterer@cargo.co" }], wa: [] } }],
    companies: [],
    vessel_contacts: [],
    vessel_positions: [],
    logical_sources: [],
    cargo_orders: [],
    mining_cursor: [],
    audit_log: [],
  });
  const stats = await runGraphUpdate("t-1", db.client as never, { pageSize: 10 });
  assert.equal(stats.fresh_orders_written, 1, "the graph pass wrote the heard row — no separate lane, no missed trigger");
  assert.equal(db.tables.cargo_orders.length, 1);
});

// ── 0085 read-path enforcement pins ──

test("X42.8: the 0085 migration gates BOTH views on valid_until + the 10-day rule, re-asserts security_invoker, and makes heard-dedup structural", () => {
  const sql = readFileSync(new URL("../supabase/migrations/0085_x42_validity.sql", import.meta.url), "utf8");
  const tonnage = sql.slice(sql.indexOf("view open_tonnage_current"), sql.indexOf("view open_cargo_current"));
  const cargo = sql.slice(sql.indexOf("view open_cargo_current"));
  for (const [name, body] of [["open_tonnage_current", tonnage], ["open_cargo_current", cargo]] as const) {
    assert.ok(body.includes("valid_until is null or f.valid_until > now()"), `${name}: X42.4 expiry is in the read path`);
    assert.ok(body.includes("window_to > now() - interval '10 days'"), `${name}: the X42.5 10-day rule replaced the 5-day constant`);
  }
  assert.equal((sql.match(/security_invoker = true/g) ?? []).length, 2, "the X9 dogfood rule: every recreated view re-asserts it in the same migration");
  assert.ok(sql.includes("alter table evidence_facets add column if not exists valid_until"));
  assert.ok(sql.includes("cargo_orders_heard_dedup"), "the heard-dedup key is a unique index, not a hope");
  assert.ok(sql.includes("where status = 'heard'"), "the dedup index is scoped to heard rows");
});
