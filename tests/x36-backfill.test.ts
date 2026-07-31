/**
 * X36 — the campaign backfill's writers, executed: coalesce never overwrites,
 * channels dedupe, orders are idempotent and dated to when they were HEARD.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  coalesceVessel, upsertVessels, positionRow, upsertContacts,
  insertCargoOrders, insertSuppressionSeeds, X36_SUPPRESSION_SEEDS, channelKey,
} from "../lib/backfill/x36-writers";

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
        if (m === "contains") {
          const needle = typeof v === "string" ? v : JSON.stringify(v).slice(1, -1);
          return JSON.stringify(r[c] ?? {}).includes(needle);
        }
        return true;
      }));
      const inserted = () => rec.payload
        ? { ...(rec.payload as Record<string, unknown>), id: (rec.payload as Record<string, unknown>).id ?? `fake-${ops.length}` }
        : null;
      b.maybeSingle = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: inserted(), error: null }
        : { data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: inserted(), error: null }
        : { data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.upsert = (p: unknown) => { rec.op = "upsert"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: filtered(), error: null }).then(ok);
      return b;
    },
  };
  return { client, ops };
}

test("coalesceVessel: fills ONLY the nulls — a stored value is never overwritten by a backfill", () => {
  const out = coalesceVessel(
    { imo: 9523756, name: "LADY ANNA", dwt: 5269, built_year: null, flag: null, operator_name: null },
    { imo: 9523756, name: "LADY ANNA ", dwt: 99999, built_year: 2008, flag: "NL", operator_name: "Deval Shipping" },
  );
  assert.equal(out.name, undefined, "a stored name stands");
  assert.equal(out.dwt, undefined, "a stored dwt stands — a wrong backfill number cannot overwrite it");
  assert.equal(out.built_year, 2008);
  assert.equal(out.flag, "NL");
  assert.equal(out.operator_name, "Deval Shipping");
});

test("upsertVessels: new rows insert with identity fields; existing rows coalesce", async () => {
  const db = fakeDb({ vessels: [{ imo: 1, name: "EXISTING", dwt: null }] });
  const errors: string[] = [];
  const r = await upsertVessels(db.client as never, [
    { imo: 1, name: "IGNORED", dwt: 5200 },
    { imo: 2, name: "NEW SHIP", dwt: 8000, flag: "UA" },
    { imo: -3, name: "BAD" },
  ], errors);
  assert.equal(r.inserted, 1);
  assert.equal(r.coalesced, 1);
  assert.equal(errors.length, 1, "an invalid imo is named, never silently skipped");
  const ins = db.ops.find((o) => o.table === "vessels" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(ins.identity_kind, "imo");
  assert.equal(ins.identity_confidence, "inbox_corroborated");
  const upd = db.ops.find((o) => o.table === "vessels" && o.op === "update")!.payload as Record<string, unknown>;
  assert.deepEqual(upd, { imo: 1, dwt: 5200, operator_source: "web_resolution" }, "only the missing fields are filled");
});

test("positionRow: both table shapes, ts = the FIX time (X31.1), geo = point(lon,lat)", () => {
  const row = positionRow({ imo: 9523756, lat: 45.3, lon: 29.7, ts: "2026-07-31T06:00:00Z", draught_m: 3.2, destination_text: "RENI", source: "datalastic" });
  assert.equal(row.ts, "2026-07-31T06:00:00Z");
  assert.equal(row.observed_at, "2026-07-31T06:00:00Z", "never the insert time");
  assert.equal(row.geo, "(29.7,45.3)", "point is (lon,lat) — never reversed");
  assert.equal(row.source, "datalastic");
});

test("upsertContacts: a matching channel merges instead of duplicating; the company is created once", async () => {
  const db = fakeDb({
    companies: [],
    contacts: [{ id: "ct-1", tenant_id: "t-1", company_id: null, channel_ids: { email: [{ v: "cuneyd@deval.com" }] } }],
  });
  const errors: string[] = [];
  const r = await upsertContacts(db.client as never, "t-1", [
    { name: "Cuneyd Buyukkoroglu", title: "Chartering Coordinator", company: "DEVBULK", emails: ["cuneyd@deval.com"], phones: ["+90 532 292 09 30"], source: "counterparty_referral", confirmation_tier: "user_supplied" },
    { name: "Fleet Desk", company: "DEVBULK", emails: ["fleet@deval.com"], source: "counterparty_referral" },
  ], errors);
  assert.equal(r.companies, 1, "DEVBULK created once for both");
  assert.equal(r.contacts, 1, "only the genuinely new contact inserts");
  assert.equal(r.merged, 1, "the matching channel merges");
  const merge = db.ops.find((o) => o.table === "contacts" && o.op === "update" && (o.payload as Record<string, unknown>).channel_ids)!;
  const ids = (merge.payload as { channel_ids: { wa: { v: string }[] } }).channel_ids;
  assert.ok(ids.wa.some((e) => e.v.includes("532")), "the phone rides onto the existing contact");
  assert.equal(errors.length, 0);
});

test("insertCargoOrders: idempotent per campaign_ref, private, heard_at = the message date", async () => {
  const db = fakeDb({ cargo_orders: [{ id: "co-0", tenant_id: "t-1", terms: { campaign_ref: "izmail-0730-A" } }] });
  const errors: string[] = [];
  const n = await insertCargoOrders(db.client as never, "t-1", [
    { ref: "izmail-0730-A", commodity: "barley", quantity_mt: 5000, laycan_from: "2026-07-31", laycan_to: "2026-08-02", load_port: "Izmail", disch_port: "Egypt Med", terms: { rates: "idea" }, heard_at: "2026-07-30T09:00:00Z" },
    { ref: "izmail-0730-B", commodity: "wheat", quantity_mt: null, laycan_from: null, laycan_to: null, load_port: "Izmail", disch_port: "Egypt Med", terms: {}, heard_at: "2026-07-30T09:00:00Z" },
  ], errors);
  assert.equal(n, 1, "the existing campaign_ref is a re-run skip, not a duplicate");
  const ins = db.ops.find((o) => o.table === "cargo_orders" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(ins.private, true, "a desk's own orders are private-plane (X36.3)");
  assert.equal(ins.heard_at, "2026-07-30T09:00:00Z", "X31.1: heard, not inserted");
  assert.equal((ins.terms as Record<string, unknown>).campaign_ref, "izmail-0730-B");
});

test("the suppression seeds are exactly the SOW's five, scoped, and 23505-tolerant", async () => {
  assert.equal(X36_SUPPRESSION_SEEDS.length, 5);
  assert.equal(X36_SUPPRESSION_SEEDS.filter((s) => s.scope === "domain")[0].channel_id, "astramar.net");
  const db = fakeDb({ contact_suppression: [] });
  const errors: string[] = [];
  const n = await insertSuppressionSeeds(db.client as never, "t-1", errors);
  assert.equal(n, 5);
  assert.equal(errors.length, 0);
  const reasons = db.ops.filter((o) => o.table === "contact_suppression").map((o) => String((o.payload as { reason: string }).reason));
  assert.ok(reasons.some((r) => r.includes("422")), "the dead-number case carries its evidence class");
  assert.ok(reasons.some((r) => r.includes("550")), "the bounces carry theirs");
});

test("channelKey: emails lowercase, phones digits-only", () => {
  assert.equal(channelKey("Cuneyd@Deval.COM"), "cuneyd@deval.com");
  assert.equal(channelKey("+90 532 616 55 63"), "905326165563");
});
