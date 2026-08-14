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
function fakeDb(
  tables: Record<string, Record<string, unknown>[]>,
  opts: {
    uniqueOn?: Record<string, string>;
    /** Per-table insert-failure hook — simulates Postgres rejections (e.g. the
     *  22007 invalid-date literal of the 2026-08-09 wedge). Return null to pass. */
    failInsert?: Record<string, (p: Record<string, unknown>) => { message: string; code?: string } | null>;
  } = {},
) {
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
      b.range = () => chain(); // pagination is a no-op in the fake — the fake serves the whole table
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
        const hookErr = opts.failInsert?.[table]?.(p as Record<string, unknown>) ?? null;
        if (hookErr) return hookErr;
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

const foStats = (): FreshOrderStats => ({ fresh_orders_written: 0, fresh_orders_refreshed: 0, fresh_orders_skipped_stale: 0, fresh_orders_skipped_offer: 0 });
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
  const stats = await runGraphUpdate("t-1", db.client as never, { pageSize: 10, now: () => NOW });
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

// ── X42.9 — commission split + counterparty type ──

test("X42.9: source_type maps the X29 role vocabulary — cargo side direct, intermediaries broker, never guessed", async () => {
  const { sourceTypeForRole } = await import("../lib/mining/fresh-orders");
  assert.equal(sourceTypeForRole("charterer"), "direct");
  assert.equal(sourceTypeForRole("trader"), "direct");
  assert.equal(sourceTypeForRole("shipowner"), "direct", "an owner offering its own cargo side is direct");
  assert.equal(sourceTypeForRole("operator"), "direct");
  assert.equal(sourceTypeForRole("owners_broker"), "broker");
  assert.equal(sourceTypeForRole("cargo_broker"), "broker");
  assert.equal(sourceTypeForRole("agent"), "broker");
  assert.equal(sourceTypeForRole("snp_broker"), "broker");
  assert.equal(sourceTypeForRole("not_maritime"), "unknown");
  assert.equal(sourceTypeForRole(null), "unknown", "no DB mark → unknown, stated not guessed");
});

test("X42.9: the heard row carries comm split + source_type + the stated role verbatim", async () => {
  const db = fakeDb({ cargo_orders: [] });
  const stats = foStats();
  const ev = cargoEv("ev-1", "2026-08-04T09:00:00Z", {
    payload: { subject: "wheat 30,000 mt", value: 30000, unit: "mt", load_port: "reni", disch_port: "alexandria", laycan_from: "2026-08-10", laycan_to: "2026-08-15", comm_adcom_pct: 2.5, comm_broker_pct: 1.25, comm_total_pct: 3.75 },
  });
  await materializeFreshOrders(db.client as never, "t-1", [ev], senders as never, stats, {
    now: () => NOW,
    roleForSender: (sender, channel) => (sender === "charterer@cargo.co" && channel === "email" ? "charterer" : null),
  });
  const terms = db.tables.cargo_orders[0].terms as Record<string, unknown>;
  assert.equal(terms.comm_adcom_pct, 2.5);
  assert.equal(terms.comm_broker_pct, 1.25);
  assert.equal(terms.comm_total_pct, 3.75);
  assert.equal(terms.source_type, "direct", "a charterer's order reaches us directly");
  assert.equal(terms.source_role, "charterer", "the stated account's own type, verbatim");
});

test("X42.9: the extraction schema carries the commission fields, additive", () => {
  const fact = {
    subject: "wheat stem", value: 30000, unit: "mt", currency: null, dwt: null,
    laycan_from: null, laycan_to: null, load_port: "reni", disch_port: null,
    indicated_rate: null, indicated_rate_unit: null, eta_port: null, eta_date: null,
    comm_adcom_pct: 2.5, comm_broker_pct: 1.25, comm_total_pct: null,
    confidence: 0.8, null_reason: null,
  };
  const parsed = ExtractionResultSchema.parse({ facts: [fact] }).facts[0];
  assert.equal(parsed.comm_broker_pct, 1.25);
  // legacy payloads (no comm fields at all) still parse
  const legacy = ExtractionResultSchema.parse({ facts: [{
    subject: "s", value: null, unit: null, currency: null, dwt: null,
    laycan_from: null, laycan_to: null, load_port: null, disch_port: null,
    confidence: 0.5, null_reason: null,
  }] }).facts[0];
  assert.equal(legacy.comm_total_pct, null);
});

// ── X42.10 — arrival-keyed intake + resolve rotation ──

test("X42.10: the 0086 migration carries the arrival column, the per-lane marker, the rotation stamp, and the SAFE repair", () => {
  const sql = readFileSync(new URL("../supabase/migrations/0086_x42_10_arrival_intake.sql", import.meta.url), "utf8");
  assert.ok(sql.includes("add column if not exists created_at"), "arrival time exists");
  assert.ok(sql.includes("add column if not exists mined_at"), "the mining lane's own marker");
  assert.ok(sql.includes("add column if not exists resolve_attempted_at"), "the rotation stamp");
  assert.ok(sql.includes("messages_unmined_idx"), "the intake index");
  // the mined-but-never-extracted repair must NOT reopen gate-terminal or ingest-suppressed rows
  assert.ok(sql.includes("not exists (select 1 from extraction_runs"), "extracted rows stay closed");
  assert.ok(sql.includes("triage_labels->>'gate'"), "X28.5 gate-marked rows stay closed");
  assert.ok(sql.includes("'suppressed'"), "ingest-suppressed rows stay closed");
});

test("X42.10: every resolve candidate is attempt-stamped so the queue rotates (no sticky first-25)", async () => {
  const db = fakeDb({
    companies: [
      { id: "co-1", tenant_id: "t-1", name: "Ghost One", role: null, can_supply_tonnage: null, resolve_attempted_at: null },
      { id: "co-2", tenant_id: "t-1", name: "Ghost Two", role: null, can_supply_tonnage: null, resolve_attempted_at: null },
    ],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: "co-1", channel_ids: { email: [{ v: "one@ghost.co" }] } },
               { id: "ct-2", tenant_id: "t-1", company_id: "co-2", channel_ids: { email: [{ v: "two@ghost.co" }] } }],
    messages: [], // no history for either
  });
  const { runCounterpartyResolve } = await import("../lib/mining/resolve");
  const stats = await runCounterpartyResolve("t-1", 25, db.client as never);
  assert.equal(stats.no_history, 2);
  const stamps = db.ops.filter((o) => o.table === "companies" && o.op === "update" && "resolve_attempted_at" in (o.payload as Record<string, unknown>));
  assert.equal(stamps.length, 2, "both ghosts are stamped — next round reads the REST of the queue, not the same 25 again");
  // and the scan itself carries the rotation order (static pin: the fake applies no ordering)
  const src = readFileSync(new URL("../lib/mining/resolve.ts", import.meta.url), "utf8");
  assert.match(src, /\.order\("resolve_attempted_at", \{ ascending: true, nullsFirst: true \}\)/);
});

// ── the 2026-08-09 production wedge: poison laycan text vs the DATE column ──
// graph-update ran ok=true, claimed 0, for two days: asDate's Date.parse()
// check accepted "05 September" and slice(0,10) shipped "05 Septemb" into a
// Postgres date column; the throw aborted the tenant pass BEFORE the cursor
// upsert, so the same row re-killed every run. Three walls now hold: the
// ISO-shape gate, the per-row catch, and the graph-level catch.

test("wedge: broker-format laycans reach the deterministic parser — never Date.parse+slice", async () => {
  const { parseLaycanDate } = await import("../lib/mining/fresh-orders");
  const heard = "2026-08-05T09:00:00Z";
  assert.equal(parseLaycanDate("05 September", heard), "2026-09-05", "the exact production poison string");
  assert.equal(parseLaycanDate("22 August", heard), "2026-08-22", "the 2026-08-06 variant");
  assert.equal(parseLaycanDate("2026-08-10", heard), "2026-08-10", "ISO date passes through");
  assert.equal(parseLaycanDate("2026-08-10T12:00:00Z", heard), "2026-08-10", "ISO datetime → date");
  assert.equal(parseLaycanDate(" 2026-8-1 ", heard), "2026-08-01", "unpadded ISO re-pads");
  assert.equal(parseLaycanDate("08-10", heard), null, "the 2026-08-07 variant: numeric-only is ambiguous — inference, never a guess");
  assert.equal(parseLaycanDate("2026-02-29", heard), null, "not a real date in 2026 — same crash class");
  assert.equal(parseLaycanDate("2026-13-01", heard), null, "month 13 never reaches the column");
  assert.equal(parseLaycanDate("31 Sep 2026", heard), "2026-09-30", "day clamps to the month's real end");
  assert.equal(parseLaycanDate("5-9 JAN", "2026-03-10T00:00:00Z"), "2027-01-09", "bare month/day rolls forward (unchanged)");
});

test("wedge: one poison row fails ALONE and LOUDLY — the rest of the batch lands, nothing throws", async () => {
  const db = fakeDb({ cargo_orders: [] }, {
    failInsert: {
      cargo_orders: (p) => String((p.terms as Record<string, unknown>)?.cargo ?? "").includes("poison")
        ? { message: 'invalid input syntax for type date: "05 Septemb"', code: "22007" }
        : null,
    },
  });
  const stats = foStats();
  const poison = cargoEv("ev-1", "2026-08-04T09:00:00Z", { payload: { subject: "poison clinker 5,000 mt", value: 5000, load_port: "iskenderun", disch_port: "djibouti" } });
  const good = cargoEv("ev-2", "2026-08-04T10:00:00Z", { source_message_id: "msg-ev-1" });
  await materializeFreshOrders(db.client as never, "t-1", [poison, good], senders as never, stats, { now: () => NOW });
  assert.equal(stats.fresh_orders_failed, 1, "the poison row is counted");
  assert.ok((stats.errors ?? [])[0]?.includes("ev-1"), "…and NAMED — the run says which evidence row failed");
  assert.equal(stats.fresh_orders_written, 1, "the good row landed regardless");
  assert.equal(db.tables.cargo_orders.length, 1);
});

test("wedge: a fresh-orders failure never blocks graphing — the cursor still advances", async () => {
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
  }, {
    failInsert: { cargo_orders: () => ({ message: 'invalid input syntax for type date: "05 Septemb"', code: "22007" }) },
  });
  const stats = await runGraphUpdate("t-1", db.client as never, { pageSize: 10, now: () => NOW });
  assert.equal(stats.evidence_scanned, 1, "the page was graphed");
  assert.equal(db.tables.mining_cursor.length, 1, "the cursor row was written");
  assert.equal(db.tables.mining_cursor[0].graphed_before, "2026-08-04T10:00:00Z", "…and ADVANCED past the page — the wedge cannot recur");
  assert.equal(stats.fresh_orders_failed, 1);
  assert.ok(stats.errors.some((e) => e.includes("invalid input syntax")), "the failure is loud on the run, not fatal to the lane");
  assert.equal(db.tables.cargo_orders.length, 0);
});

test("ISO-laycan prompt: both extraction prompts carry the same date doctrine, and the date anchor is wired", () => {
  const single = readFileSync(new URL("../lib/pipeline/extract.ts", import.meta.url), "utf8");
  const batch = readFileSync(new URL("../lib/pipeline/extract-batch.ts", import.meta.url), "utf8");
  for (const [name, src] of [["extract.ts", single], ["extract-batch.ts", batch]] as const) {
    assert.ok(src.includes("ALWAYS as full ISO dates (YYYY-MM-DD)"), `${name}: the ISO rule is stated`);
    assert.ok(src.includes("stay VERBATIM in"), `${name}: vague terms (SPOT/PPT/early SEP) are never converted`);
    assert.ok(src.includes("never a guessed year"), `${name}: the no-guess floor survives`);
  }
  // the anchor actually reaches the model — not just the instruction
  assert.ok(single.includes("MESSAGE DATE: ${opts.messageDate.slice(0, 10)}"), "single path prepends the trusted date line");
  assert.ok(single.includes("messageDate: message.received_at"), "worker passes received_at (X42.1: the truth date)");
  assert.ok(single.includes("message_date: m.received_at.slice(0, 10)"), "batch caller stamps message_date per item");
  assert.ok(batch.includes("message_date?: string"), "batch item shape carries the anchor, optional for eval fixtures");
  assert.ok(single.includes('"extract-v0.7"'), "behavior change → extractor version bumped (invariant 5)");
});

test("unknown laycan terms stay VERBATIM on the order row — reprocessable later, never lost", async () => {
  const db = fakeDb({ cargo_orders: [], laycan_doctrine: [] });
  const stats = foStats();
  const ev = cargoEv("ev-1", "2026-08-04T09:00:00Z", {
    payload: { laycan_from: "first half Oct subject stem", laycan_to: null },
  });
  await materializeFreshOrders(db.client as never, "t-1", [ev], senders as never, stats, { now: () => NOW });
  assert.equal(stats.fresh_orders_written, 1);
  const row = db.tables.cargo_orders[0];
  assert.equal(row.laycan_from, null, "no parser or doctrine reads it today — the COLUMN stays null");
  const terms = row.terms as Record<string, unknown>;
  assert.equal(terms.laycan_text_from, "first half Oct subject stem", "…but the verbatim rides the row for a future pass");
  assert.equal(terms.laycan_text_to, null);
  // and a parsed order carries its verbatim too — provenance for every date
  const db2 = fakeDb({ cargo_orders: [], laycan_doctrine: [] });
  await materializeFreshOrders(db2.client as never, "t-1",
    [cargoEv("ev-2", "2026-08-04T10:00:00Z", { payload: { laycan_from: "05 September" } })], senders as never, foStats(), { now: () => NOW });
  const row2 = db2.tables.cargo_orders[0];
  assert.equal(row2.laycan_from, "2026-09-05", "the wedge string parses");
  assert.equal((row2.terms as Record<string, unknown>).laycan_text_from, "05 September", "and its verbatim source is on the row");
});

test("the order row carries the order's own words + both clocks (heard_at = message date, materialized_at = lane time)", async () => {
  const db = fakeDb({ cargo_orders: [], laycan_doctrine: [] });
  const stats = foStats();
  const ev = cargoEv("ev-1", "2026-08-04T09:00:00Z", {
    payload: { source_text: "PLS PROPOSE SUITABLE TNG\nwheat 30,000 mt Reni/Alexandria\n10-15 AUG\n2.5 ADCOM" },
  });
  await materializeFreshOrders(db.client as never, "t-1", [ev], senders as never, stats, { now: () => NOW });
  const terms = db.tables.cargo_orders[0].terms as Record<string, unknown>;
  assert.ok(String(terms.source_text).includes("PLS PROPOSE SUITABLE TNG"), "the full text rides the row");
  assert.equal(terms.heard_at, "2026-08-04T09:00:00Z", "heard_at = when the MESSAGE arrived (X42.1)");
  assert.equal(terms.materialized_at, NOW.toISOString(), "materialized_at = when the lane resolved it");
  // and the extractor attaches the text to cargo_order facts only (static pin)
  const src = readFileSync(new URL("../lib/pipeline/extract.ts", import.meta.url), "utf8");
  assert.ok(src.includes('factType === "cargo_order" ? { source_text: text.slice(0, 8000) }'), "capped, cargo_order-only attach at the evidence write");
});

test("X29+website: domain from the company's OWN sending addresses; both model paths carry web evidence", async () => {
  const { companyWebDomain } = await import("../lib/mining/resolve");
  assert.equal(companyWebDomain([
    { channel_ids: { email: [{ v: "ops@arklow.ie" }, { v: "chartering@arklow.ie" }] } },
    { channel_ids: { email: ["broker@gmail.com"] } },        // free-mail is never a company site
  ]), "arklow.ie");
  assert.equal(companyWebDomain([{ channel_ids: { email: ["x@hotmail.com"] } }]), null);
  assert.equal(companyWebDomain([]), null);
  // static pins: Luna gets the site LINK (browses natively); the DeepSeek
  // retry gets FETCHED context (no browsing); both are marked untrusted
  const src = readFileSync(new URL("../lib/mining/resolve.ts", import.meta.url), "utf8");
  assert.ok(src.includes("COMPANY WEBSITE: https://"), "Luna path carries the link to consult");
  assert.ok(src.includes("WEBSITE CONTEXT (fetched via search"), "fallback path carries fetched snippets");
  assert.ok(src.includes("model: MODELS.extractionFallback"), "the retry rides the no-web model with the fetched block");
  assert.ok((src.match(/UNTRUSTED/g) ?? []).length >= 2, "both web blocks are marked untrusted");
  assert.ok(src.includes("web_domain: webDomain"), "the derivation records which site evidence rode the verdict");
});

test("the doubled-/api/v1 class is dead: every Unipile caller rides unipileBase, no local joins", () => {
  const syncSrc = readFileSync(new URL("../lib/email/sync.ts", import.meta.url), "utf8");
  const repairSrc = readFileSync(new URL("../app/api/workers/email-repair/route.ts", import.meta.url), "utf8");
  for (const [name, src] of [["email/sync.ts", syncSrc], ["email-repair/route.ts", repairSrc]] as const) {
    assert.ok(src.includes("unipileBase"), `${name}: uses the canonical base`);
    assert.ok(!/\/api\/v1\/\$\{/.test(src), `${name}: no hand-joined /api/v1 path (the 953-cycle 404 class)`);
  }
});

test("the folders endpoint is /folders — the invented email_folders name stays dead", () => {
  const src = readFileSync(new URL("../lib/email/sync.ts", import.meta.url), "utf8");
  assert.ok(src.includes('api("folders"'), "probe-verified endpoint name");
  assert.ok(!src.includes('api("email_folders"'), "the 404 name never returns");
});

test("release lane: the third slice(0,10) wedge instance is dead — text never reaches date/int columns", async () => {
  const { tonnageFromEvidence } = await import("../lib/market/release");
  const row = tonnageFromEvidence({ imo: 9000001, payload: { subject: "MV VAN HUI", dwt: 56466.6, load_port: "ghtem", laycan_from: "early August" } });
  assert.ok(row, "the row still lands — absence is honest, rejection is not");
  assert.equal(row!.fields.open_date, null, '"early August" never becomes "early Augu"');
  assert.equal(row!.fields.dwt, 56467, "decimals round for the integer column");
  const iso = tonnageFromEvidence({ imo: 9000002, payload: { subject: "MV OK", dwt: 30000, load_port: "trger", laycan_from: "2026-08-20T00:00:00Z" } });
  assert.equal(iso!.fields.open_date, "2026-08-20", "ISO datetimes still normalize");
});
