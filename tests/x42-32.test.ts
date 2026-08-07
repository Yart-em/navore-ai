/**
 * X42.32 — the alias-plane poisoning fixes: (a) name-shape validation at the
 * upsert door, (b) the offer-skip's trust floor for unresolved aliases,
 * (c) the skip NAMES its match, (d) the Exodus 3-cargo golden: three orders
 * in the mail = three orders on the board, a ghost alias notwithstanding.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { aliasForVesselSubject } from "../lib/pipeline/vessel-alias-upsert";
import {
  loadVesselNameSet,
  materializeFreshOrders,
  OFFER_SKIP_ALIAS_CONFIDENCE,
  type FreshOrderStats,
} from "../lib/mining/fresh-orders";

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
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte"]) {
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
          if (m === "gte") return String(r[col] ?? "") >= String(v);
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

// ---------- (a) the name-shape gate ----------

test("X42.32(a): junk-shaped subjects never become aliases; real hull names still do", () => {
  // the ghost that ate the Exodus order, and its family
  assert.equal(aliasForVesselSubject("Harmless bulk cargo"), null, "the ghost itself");
  assert.equal(aliasForVesselSubject("55,000 mt wheat stem"), null, "quantity + commodity phrase");
  assert.equal(aliasForVesselSubject("cargo order"), null);
  assert.equal(aliasForVesselSubject("wheat"), null, "a bare commodity is never a hull");
  assert.equal(aliasForVesselSubject("clinker"), null);
  assert.equal(aliasForVesselSubject("deadweight tonnage"), null);
  assert.equal(aliasForVesselSubject(""), null);
  assert.equal(aliasForVesselSubject(null), null);
  // real names survive — including ones with commodity-adjacent words and prefixes
  assert.equal(aliasForVesselSubject("MV KIANA"), "mv kiana");
  assert.equal(aliasForVesselSubject("M/T LADY ANNA"), "m t lady anna", "the m/t prefix survives normalization");
  assert.equal(aliasForVesselSubject("BULK JAPAN"), "bulk japan", "a real name carrying 'bulk' is not junk");
  assert.equal(aliasForVesselSubject("STEEL QUEEN"), "steel queen", "a multi-word name with a commodity word still can be a hull");
});

// ---------- (b) the offer-skip trust floor ----------

test("X42.32(b): the offer-skip trusts vessels + resolved/confident aliases — never a low-confidence ghost", async () => {
  const db = fakeDb({
    vessels: [{ name: "KIANA" }],
    vessel_aliases: [
      { alias: "lady anna", imo: "9123456", confidence: 0.5 },       // resolved → trusted
      { alias: "aySha M", imo: null, confidence: 0.9 },              // confident unresolved → trusted
      { alias: "harmless bulk cargo", imo: null, confidence: 0.5 },  // the ghost class → NOT trusted
      { alias: "highland a", imo: null, confidence: null },          // no confidence → NOT trusted
    ],
  });
  const names = await loadVesselNameSet(db.client as never);
  assert.ok(names.has("kiana"), "the registry name");
  assert.ok(names.has("lady anna"), "a resolved alias at any confidence");
  assert.ok(names.has("aysha m"), "a confident unresolved alias");
  assert.ok(!names.has("harmless bulk cargo"), "the ghost may drive resolution, never veto an order");
  assert.ok(!names.has("highland a"), "confidence-less unresolved aliases stay out");
  assert.equal(OFFER_SKIP_ALIAS_CONFIDENCE, 0.6);
});

// ---------- (c) + (d) the named skip and the Exodus golden ----------

const NOW = new Date("2026-08-05T12:00:00Z");
const cargoEv = (id: string, subject: string, over: Record<string, unknown> = {}) => ({
  id, tenant_id: "t-1", fact_type: "cargo_order",
  payload: { subject, value: 30000, unit: "mt", load_port: "constantza", disch_port: "alexandria", laycan_from: "2026-08-10", laycan_to: "2026-08-15", ...(over.payload ?? {}) },
  observed_at: "2026-08-04T09:00:00Z", source_message_id: `msg-${id}`, ...over,
});
const foStats = (): FreshOrderStats => ({ fresh_orders_written: 0, fresh_orders_refreshed: 0, fresh_orders_skipped_stale: 0, fresh_orders_skipped_offer: 0 });
const senders = new Map([["msg-ev-1", { sender: "charterer@cargo.co", channel: "email", received_at: "2026-08-04T09:00:00Z" }]]);

test("X42.32(c): the offer-skip names WHICH vessel-plane name matched", async () => {
  const db = fakeDb({
    cargo_orders: [],
    vessels: [{ name: "ANTARI" }],
    vessel_aliases: [],
  });
  const stats = foStats();
  await materializeFreshOrders(db.client as never, "t-1",
    [cargoEv("ev-1", "ANTARI")], senders as never, stats, { now: () => NOW });
  assert.equal(stats.fresh_orders_skipped_offer, 1);
  assert.equal(stats.fresh_orders_written, 0);
  assert.ok(stats.notes?.some((n) => n.includes("ANTARI") && n.includes("antari")), "the note names subject AND matched name");
});

test("X42.32(d) GOLDEN: the Exodus 3-cargo circular mints exactly 3 orders — the ghost alias cannot eat one", async () => {
  const db = fakeDb({
    cargo_orders: [],
    vessels: [],
    vessel_aliases: [
      // the production ghost, verbatim — imo-null, extraction-confidence
      { alias: "harmless bulk cargo", imo: null, confidence: 0.5, source: "extraction" },
    ],
  });
  const stats = foStats();
  const evs = [
    cargoEv("ev-1", "Harmless bulk cargo 55-60,000 mt", { payload: { subject: "Harmless bulk cargo 55-60,000 mt", value: 55000, qty_max: 60000, load_port: "wci", disch_port: "chittagong" } }),
    cargoEv("ev-2", "wheat 30,000 mt"),
    cargoEv("ev-3", "clinker 25,000 mt", { payload: { subject: "clinker 25,000 mt", value: 25000, load_port: "constanta", disch_port: "mundra" } }),
  ];
  const allSenders = new Map(evs.map((e) => [e.source_message_id, { sender: "broker@exodus.gr", channel: "email", received_at: "2026-08-04T09:00:00Z" }]));
  await materializeFreshOrders(db.client as never, "t-1", evs as never, allSenders as never, stats, { now: () => NOW });
  assert.equal(stats.fresh_orders_written, 3, "three orders in the mail = three orders on the board");
  assert.equal(stats.fresh_orders_skipped_offer, 0, "no order vetoed by a ghost");
  assert.equal(db.tables.cargo_orders.length, 3);
});

test("X42.32(b) complement: a TRUSTED alias still vetoes — the guard lost no teeth", async () => {
  const db = fakeDb({
    cargo_orders: [],
    vessels: [],
    vessel_aliases: [{ alias: "green dolphin", imo: "9765432", confidence: 0.9 }],
  });
  const stats = foStats();
  await materializeFreshOrders(db.client as never, "t-1",
    [cargoEv("ev-1", "GREEN DOLPHIN")], senders as never, stats, { now: () => NOW });
  assert.equal(stats.fresh_orders_skipped_offer, 1, "a resolved hull seeking cargo is an offer, not an order");
  assert.equal(stats.fresh_orders_written, 0);
});
