/**
 * X42.33(a)+(a2)+(m) — the tolerance producer, the unified floor, and the
 * SF→dwt back-calculation. The band's tolerance branch never fired in
 * production (a reader, no writer); these pins keep the producers honest.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { deadweightBand } from "../lib/engine/matching/x40";
import { deriveStemTolerance, parseOptionDirection, resolveStowageFactor } from "../lib/engine/matching/stem";
import { materializeFreshOrders, type FreshOrderStats } from "../lib/mining/fresh-orders";
import { ExtractionResultSchema } from "../lib/pipeline/extract";

// ---------- (a)(i) the stem/tolerance derivation ----------

test("X42.33(a)(i): a ranged stem converts to midpoint + tolerance, the conversion NAMED", () => {
  const r = deriveStemTolerance(55_000, 60_000)!;
  assert.equal(r.stem, 57_500);
  assert.ok(Math.abs(r.tolerance - 5000 / 115000) < 1e-9, "tolerance = (max−min)/(min+max) — min/max reconstruct exactly");
  assert.equal(57_500 * (1 - r.tolerance), 55_000);
  assert.equal(Math.round(57_500 * (1 + r.tolerance)), 60_000);
  assert.ok(r.note.includes("55,000–60,000") && r.note.includes("±4.35%"), "the response names the conversion");
  assert.equal(deriveStemTolerance(55_000, 55_000), null, "no range, no conversion");
  assert.equal(deriveStemTolerance(60_000, 55_000), null, "inverted range refused");
});

test("X42.33(a)(i): the option direction parses from broker terms text", () => {
  assert.equal(parseOptionDirection("55,000 MT 10 PCT MOLOO"), "owners");
  assert.equal(parseOptionDirection("30,000 mt wheat +5% in OO"), "owners");
  assert.equal(parseOptionDirection("25,000 CLINKER MOLCHOPT"), "charterers");
  assert.equal(parseOptionDirection("10% chopt"), "charterers");
  assert.equal(parseOptionDirection("55-60,000 mt harmless bulk"), null, "unconfirmed stays null — stated, never guessed");
  assert.equal(parseOptionDirection(null), null);
});

// ---------- (a2) the unified floor ----------

test("X42.33(a2): same min-declarable → SAME floor from both branches; the constant is named", () => {
  const fixed = deadweightBand({ qty_mt: 55_000, stowage_factor: 0.55, laden_nm: 800 });
  const tol = deadweightBand({ qty_mt: 57_500, tolerance: 5000 / 115000, option_direction: "owners", stowage_factor: 0.55, laden_nm: 800 });
  assert.equal(fixed.min_dwt, 56_300, "55,000 + 1,300 regional");
  assert.equal(tol.min_dwt, fixed.min_dwt, "min-declarable 55,000 + 1,300 — one floor from both branches");
  assert.ok(tol.notes.some((n) => n.includes("regional constants 1300")), "the band notes name the constant");
  // and on an OCEAN leg the floor is still regional (the 1,680 rides intake only)
  const ocean = deadweightBand({ qty_mt: 55_000, stowage_factor: 0.55, laden_nm: 5405 });
  assert.equal(ocean.min_dwt, 56_300, "the floor asks 'can she lift AT ALL' — tank light, top up en route");
  assert.equal(ocean.constants_mt, 1680, "ocean constants preserved for the intake arithmetic");
});

test("X42.33(a)(iii): branch provenance on the payload; absent tolerance is a NAMED assumption", () => {
  const tol = deadweightBand({ qty_mt: 57_500, tolerance: 5000 / 115000, option_direction: "owners", stowage_factor: 0.55, laden_nm: 800 });
  assert.equal(tol.branch, "tolerance");
  const fixed = deadweightBand({ qty_mt: 55_000, stowage_factor: 0.55, laden_nm: 800 });
  assert.equal(fixed.branch, "fixed_stem");
  assert.ok(fixed.notes.some((n) => n.includes("FIXED-STEM branch by stated assumption")), "the silent ?? 0 is dead");
});

// ---------- (m) the SF ladder + the cubic back-calc ----------

function sfFakeDb(rows: Record<string, unknown>[]) {
  const client = {
    from(table: string) {
      assert.equal(table, "commodity_sf");
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok);
      return b;
    },
  };
  return client;
}

test("X42.33(m)(i): the SF ladder — stated wins verbatim, commodity average named, none stays unconfirmed", async () => {
  const stated = await resolveStowageFactor(sfFakeDb([]) as never, { stowage_factor: 47, cargo_text: "wheat" });
  assert.equal(stated.source, "stated");
  assert.ok(Math.abs(stated.sfM3mt! - 47 / 35.3147) < 1e-6, "cft normalized to m³/mt");
  assert.ok(stated.note!.includes("verbatim"));

  const db = sfFakeDb([{ commodity: "wheat", sf_cft: 47 }, { commodity: "clinker", sf_cft: 26 }]);
  const assumed = await resolveStowageFactor(db as never, { stowage_factor: null, cargo_text: "55-60,000 MT WHEAT IN BULK" });
  assert.equal(assumed.source, "commodity_average");
  assert.ok(assumed.note!.includes("wheat") && assumed.note!.includes("47 cft"), "the assumption is NAMED");

  const none = await resolveStowageFactor(db as never, { stowage_factor: null, cargo_text: "harmless bulk cargo" });
  assert.equal(none.source, "none");
  assert.equal(none.sfM3mt, null, "no match → unconfirmed as today, never invented");
});

test("X42.33(m)(ii): the cubic edge back-calculates INTO deadweight — volume sets the floor, named", () => {
  // the SOW's worked example: 55k wheat @47 cft, supramax default 1.24 → ≈59,000
  const b = deadweightBand({ qty_mt: 57_500, tolerance: 5000 / 115000, option_direction: "owners", stowage_factor: 47, laden_nm: 300 });
  assert.equal(b.regime, "cubic");
  const expectFloor = Math.ceil(55_000 * (47 / 35.3147) / 1.24);
  assert.equal(b.min_dwt, expectFloor, "floor = min-declarable × SF ÷ class ratio — the band tightens from the 56,300 dwt edge");
  assert.ok(b.notes.some((n) => n.includes("set by volume") && n.includes("class ratio 1.24")), "the note names SF source and ratio");
  // a heavy cargo stays untouched
  const heavy = deadweightBand({ qty_mt: 55_000, stowage_factor: 26, laden_nm: 300 });
  assert.equal(heavy.regime, "deadweight");
  assert.equal(heavy.min_dwt, 56_300, "clinker never cubes out — the dwt edge stands");
  // the class on the order picks its ratio
  const handy = deadweightBand({ qty_mt: 57_500, tolerance: 5000 / 115000, stowage_factor: 47, laden_nm: 300, vessel_class: "handysize" });
  assert.equal(handy.min_dwt, Math.ceil(55_000 * (47 / 35.3147) / 1.30), "handysize 1.30 — a lower dwt edge than supramax");
});

// ---------- (a)(ii) the fresh-orders writer populates COLUMNS ----------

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
      let limitN: number | null = null;
      for (const m of ["eq", "neq", "is", "in", "order", "select", "or", "gt", "gte", "lt", "lte"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.not = (a?: unknown, _op?: unknown, d?: unknown) => { rec.filters.push(["not", String(a), d]); return chain(); };
      b.limit = (n: number) => { limitN = n; return chain(); };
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
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert") return Promise.resolve({ data: null, error: null }).then(ok);
        if (rec.op === "update") {
          const matched = filtered();
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: matched, error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops, tables };
}

const NOW = new Date("2026-08-05T12:00:00Z");
const foStats = (): FreshOrderStats => ({ fresh_orders_written: 0, fresh_orders_refreshed: 0, fresh_orders_skipped_stale: 0, fresh_orders_skipped_offer: 0 });
const senders = new Map([["msg-ev-1", { sender: "charterer@cargo.co", channel: "email", received_at: "2026-08-04T09:00:00Z" }]]);

test("X42.33(a)(ii): a ranged evidence writes stem MIDPOINT + tolerance + option_direction COLUMNS, conversion named", async () => {
  const db = fakeDb({ cargo_orders: [], vessels: [], vessel_aliases: [] });
  const stats = foStats();
  const ev = {
    id: "ev-1", tenant_id: "t-1", fact_type: "cargo_order",
    payload: {
      subject: "harmless bulk cargo", value: 55_000, unit: "mt", qty_max: 60_000,
      load_port: "wci", disch_port: "chittagong", laycan_from: "2026-08-10", laycan_to: "2026-08-15",
      option_direction: "owners", sf_cft: 47,
    },
    observed_at: "2026-08-04T09:00:00Z", source_message_id: "msg-ev-1",
  };
  await materializeFreshOrders(db.client as never, "t-1", [ev] as never, senders as never, stats, { now: () => NOW });
  assert.equal(stats.fresh_orders_written, 1);
  const row = db.tables.cargo_orders[0];
  assert.equal(row.stem_qty, 57_500, "the midpoint stem");
  assert.ok(Math.abs((row.tolerance as number) - 5000 / 115000) < 1e-9, "the tolerance COLUMN populated — the band's branch can finally fire");
  assert.equal(row.option_direction, "owners", "the column, not the terms graveyard");
  assert.equal(row.sf, 47, "stated SF on the column");
  assert.ok(String((row.terms as Record<string, unknown>).stem_note).includes("±4.35%"), "the conversion is named on the row");
});

test("X42.33(a)(ii): an explicit stated tolerance_pct wins over the range derivation", async () => {
  const db = fakeDb({ cargo_orders: [], vessels: [], vessel_aliases: [] });
  const stats = foStats();
  const ev = {
    id: "ev-2", tenant_id: "t-1", fact_type: "cargo_order",
    payload: { subject: "wheat", value: 30_000, unit: "mt", qty_max: 33_000, tolerance_pct: 10, option_direction: "charterers", load_port: "reni", disch_port: "alexandria" },
    observed_at: "2026-08-04T09:00:00Z", source_message_id: "msg-ev-1",
  };
  await materializeFreshOrders(db.client as never, "t-1", [ev] as never, senders as never, stats, { now: () => NOW });
  const row = db.tables.cargo_orders[0];
  assert.equal(row.tolerance, 0.1, "stated 10% → 0.1 fraction, verbatim over derived");
  assert.equal(row.option_direction, "charterers");
});

// ---------- the envelope contract carries the fields ----------

test("X42.33(a)(ii)/(m): the extraction envelope carries tolerance/option/SF/grain-cubic, additive", () => {
  const fact = {
    fact_type: "cargo_order", subject: "wheat stem", value: 30000, unit: "mt", currency: null, dwt: null,
    laycan_from: null, laycan_to: null, load_port: "reni", disch_port: null,
    indicated_rate: null, indicated_rate_unit: null, eta_port: null, eta_date: null,
    comm_adcom_pct: null, comm_broker_pct: null, comm_total_pct: null,
    qty_max: 33000, gear_required: null,
    tolerance_pct: 10, option_direction: "owners", sf_cft: 47,
    grain_cubic_m3: null, grain_cubic_cft: null,
    ports: [], confidence: 0.8, null_reason: null,
  };
  const parsed = ExtractionResultSchema.parse({ facts: [fact], contact_channels: [] }).facts[0];
  assert.equal(parsed.tolerance_pct, 10);
  assert.equal(parsed.option_direction, "owners");
  assert.equal(parsed.sf_cft, 47);
  // a legacy payload (none of the new fields) still parses with null defaults
  const legacy = ExtractionResultSchema.parse({ facts: [{
    fact_type: "open_tonnage", subject: "MV X", value: null, unit: null, currency: null, dwt: 56000,
    laycan_from: null, laycan_to: null, load_port: null, disch_port: null, confidence: 0.5, null_reason: null,
  }], contact_channels: [] }).facts[0];
  assert.equal(legacy.tolerance_pct, null);
  assert.equal(legacy.grain_cubic_cft, null);
});
