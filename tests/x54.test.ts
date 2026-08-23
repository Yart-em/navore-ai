/**
 * X54 — the vessel catalog. What this file pins:
 *
 *  - the read model: the acceptance filter ("35–45k DWT, direct owner lane,
 *    replied") returns exactly the right fixture hulls; registry_only never
 *    shows a channel; a broker lane is visibly distinct from an owner lane;
 *    the funnel line sums; the dwt-unknown bucket counts and toggles; the
 *    null-rate footer matches a hand count;
 *  - keyset pagination past a seeded 1,100-hull fixture (plus the MMSI stub
 *    phase) — no OFFSET, no overlap, no gap (X47.0b);
 *  - the X48 group pick: a named+mobile human on a SISTER company outranks a
 *    role mailbox on the hull's own subsidiary, and the sister-approach
 *    marker rides evaluateGuardrails rule 4b verbatim;
 *  - the honesty surfaces: a PostgREST error fails LOUDLY (X47.0a), receipts
 *    absent ⇒ "cannot distinguish undelivered from ignored", a stale registry
 *    ownership read is labelled, sanctions render from cache only, and the
 *    catalog writes nothing and proposes enrichment without firing it.
 *
 * The harness below is deliberately NOT fakeSupabase: the shared fake treats
 * every filter as a no-op, which would make a keyset/filter test VACUOUS — a
 * dropped clause would still "pass" (the x53 lesson). This harness parses
 * every predicate the read model emits and THROWS on any shape it cannot
 * evaluate, so a broken or dropped filter fails the test instead of being
 * ignored.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  CATALOG_EDGE_LIMIT,
  decodeCatalogCursor,
  dwtInBand,
  encodeCatalogCursor,
  fetchCatalogPage,
  imoConstraint,
  laneForHull,
  responseBucket,
  type CatalogCursor,
  type CatalogFilters,
  type LaneGraph,
} from "../lib/vessels/catalog";
import { fakeSupabase } from "./fake-supabase";

const catalogSrc = readFileSync(new URL("../lib/vessels/catalog.ts", import.meta.url), "utf8");
const routeSrc = readFileSync(new URL("../app/api/data/vessel-catalog/route.ts", import.meta.url), "utf8");
const viewSrc = readFileSync(new URL("../components/VesselsView.tsx", import.meta.url), "utf8");

const T = "t-1";
const NOW = new Date("2026-08-23T12:00:00.000Z");

/* ───────────────── the strict harness ───────────────── */

type Row = Record<string, unknown>;
type Filter = [string, ...(unknown[])];

/** Split a PostgREST or-clause on TOP-LEVEL commas only (quotes/parens nest). */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0, quoted = false, cur = "";
  for (const ch of s) {
    if (ch === '"') quoted = !quoted;
    if (!quoted) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) { out.push(cur); cur = ""; continue; }
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function cmpOp(rv: unknown, op: string, val: string): boolean {
  if (op === "is") {
    if (val === "null") return rv === null || rv === undefined;
    throw new Error(`harness: is.${val} unsupported`);
  }
  if (rv == null) return false;
  const rn = Number(rv), vn = Number(val);
  const both = Number.isFinite(rn) && Number.isFinite(vn);
  const a = both ? rn : String(rv), b = both ? vn : val;
  if (op === "eq") return a === b;
  if (op === "gt") return a > b;
  if (op === "gte") return a >= b;
  if (op === "lt") return a < b;
  if (op === "lte") return a <= b;
  throw new Error(`harness: op ${op} unsupported in a predicate`);
}

/** One predicate inside an or-clause: `col.op.value` or `and(…)`. A shape the
 *  harness cannot read must FAIL the test — never pass silently (x53). */
function evalPred(row: Row, pred: string): boolean {
  const p = pred.trim();
  if (p.startsWith("and(") && p.endsWith(")")) {
    return splitTopLevel(p.slice(4, -1)).every((q) => evalPred(row, q));
  }
  const m = /^(\w+)\.(eq|gt|gte|lt|lte|is)\.(?:"([^"]*)"|([^,\s"][^,\s]*))$/.exec(p);
  if (!m) throw new Error(`harness cannot evaluate predicate: ${p}`);
  return cmpOp(row[m[1]], m[2], m[3] ?? m[4]);
}

interface RecordedQuery { table: string; filters: Filter[]; order: { col: string; asc: boolean } | null; limit: number | null; head: boolean }

/**
 * A stand-in that HONOURS every filter the catalog emits. Anything it cannot
 * evaluate is a thrown error, not a pass — the vacuous green is the failure
 * this exists to prevent.
 */
function catalogDb(tables: Record<string, Row[]>, opts: { errors?: Record<string, { message: string }> } = {}) {
  const queries: RecordedQuery[] = [];
  const db = {
    from(table: string) {
      const rows = tables[table] ?? [];
      const rec: RecordedQuery = { table, filters: [], order: null, limit: null, head: false };
      queries.push(rec);
      const tableError = opts.errors?.[table] ?? null;

      const exec = (): Row[] => {
        let out = rows.filter((r) => rec.filters.every((f) => {
          const [m, col, v] = f;
          if (m === "eq") return String(r[col as string]) === String(v);
          if (m === "gt" || m === "gte" || m === "lt" || m === "lte") return cmpOp(r[col as string], m, String(v));
          if (m === "is") {
            if (v === null) return r[col as string] === null || r[col as string] === undefined;
            throw new Error(`harness: is(${String(v)}) unsupported`);
          }
          if (m === "in") return (v as unknown[]).some((x) => String(x) === String(r[col as string]));
          if (m === "not") {
            const [op, val] = v as [string, unknown];
            if (op === "is" && val === null) return r[col as string] !== null && r[col as string] !== undefined;
            if (op === "in" && typeof val === "string" && /^\([\d,]*\)$/.test(val)) {
              const ids = val.slice(1, -1).split(",").filter(Boolean);
              return !ids.some((x) => String(x) === String(r[col as string]));
            }
            throw new Error(`harness: not(${op}, ${String(val)}) unsupported`);
          }
          if (m === "or") return splitTopLevel(String(col)).some((p) => evalPred(r, p));
          throw new Error(`harness: filter ${m} unsupported — a clause it cannot read must FAIL here`);
        }));
        if (rec.order) {
          const { col, asc } = rec.order;
          out = [...out].sort((a, b) => {
            const av = a[col] as number | string, bv = b[col] as number | string;
            return (av < bv ? -1 : av > bv ? 1 : 0) * (asc ? 1 : -1);
          });
        }
        if (rec.limit != null) out = out.slice(0, rec.limit);
        return out;
      };

      const chain: Record<string, unknown> = {};
      chain.select = (_cols: string, o?: { count?: string; head?: boolean }) => { if (o?.head) rec.head = true; return chain; };
      for (const m of ["eq", "gt", "gte", "lt", "lte", "is", "in"]) {
        chain[m] = (col: string, v: unknown) => { rec.filters.push([m, col, v]); return chain; };
      }
      chain.not = (col: string, op: string, v: unknown) => { rec.filters.push(["not", col, [op, v]]); return chain; };
      chain.or = (clause: string) => { rec.filters.push(["or", clause]); return chain; };
      chain.order = (col: string, o?: { ascending?: boolean }) => { rec.order = { col, asc: o?.ascending !== false }; return chain; };
      chain.limit = (n: number) => { rec.limit = n; return chain; };
      chain.then = (resolve: (v: unknown) => void) => {
        if (tableError) { resolve({ data: null, error: tableError, count: null }); return; }
        const out = exec();
        if (rec.head) resolve({ data: null, error: null, count: out.length });
        else resolve({ data: out, error: null, count: out.length });
      };
      return chain;
    },
  } as unknown as SupabaseClient;
  return { db, queries };
}

/* ───────────────── the acceptance fixture ─────────────────
 *
 *  V1 9600001 38k  direct_owner, named human (mobile+email), CONFIRMED with a
 *                  quote; receipts delivered+opened → the acceptance hull
 *  V2 9600002 40k  direct_owner, sendable, reply PENDING, outreach sent, no
 *                  receipts → contacted-no-reply, receipts caveat shows
 *  V3 9600003 50k  direct_owner, confirmed — OUT of the 35–45k band
 *  V4 9600004 37k  registry_only edge only → NO lane, never a channel
 *  V5 9600005 39k  via_broker, confirmed, sendable → broker lane, distinct
 *  V6 9600006 null the dwt-unknown bucket
 *  V7 9600007 36k  direct_owner edge, company on file, contact with NO
 *                  sendable channel → company_known (X42.33e), NOT direct
 *  V8 9600008 42k  no edges at all → no lane; enrich is proposed here
 *  V9 9600009 41k  direct_owner edge to CO3 whose own contact is a ROLE
 *                  mailbox; sister CO3S carries a named+mobile+email human →
 *                  the GROUP pick wins (X48); CO3 holds a live approach on a
 *                  stem → the sister-approach marker shows
 *  S1/S2           the MMSI stub lane (identity claims, never laundered)
 */

const CO1 = "c0ffee01-0000-4000-8000-000000000001";
const CO2 = "c0ffee02-0000-4000-8000-000000000002";
const CO3 = "c0ffee03-0000-4000-8000-000000000003";
const CO3S = "c0ffee04-0000-4000-8000-000000000004";
const CO3H = "c0ffee05-0000-4000-8000-000000000005";
const CO_REG = "c0ffee06-0000-4000-8000-000000000006";
const C1 = "c0110001-0000-4000-8000-000000000001";
const C2 = "c0110002-0000-4000-8000-000000000002";
const C3 = "c0110003-0000-4000-8000-000000000003";
const C4 = "c0110004-0000-4000-8000-000000000004";
const C5 = "c0110005-0000-4000-8000-000000000005";
const C6 = "c0110006-0000-4000-8000-000000000006";
const O1 = "0b1e0001-0000-4000-8000-000000000001";
const O2 = "0b1e0002-0000-4000-8000-000000000002";
const O3 = "0b1e0003-0000-4000-8000-000000000003";
const O5 = "0b1e0005-0000-4000-8000-000000000005";
const O9 = "0b1e0009-0000-4000-8000-000000000009";
const ORDER_1 = "0dde2001-0000-4000-8000-000000000001";

function vessel(imo: number, over: Partial<Row> = {}): Row {
  return {
    imo, name: `MV FIXTURE ${imo}`, vessel_class: "supramax", dwt: 38000,
    built_year: 2012, geared: true, crane_spec: "4x30 cr", flag: "MT",
    sanctions_status: "clear", ...over,
  };
}

function fixtureTables() {
  return {
    vessels: [
      vessel(9600001),
      vessel(9600002, { dwt: 40000 }),
      vessel(9600003, { dwt: 50000, vessel_class: "panamax" }),
      vessel(9600004, { dwt: 37000 }),
      vessel(9600005, { dwt: 39000 }),
      vessel(9600006, { dwt: null }),
      vessel(9600007, { dwt: 36000 }),
      vessel(9600008, { dwt: 42000, sanctions_status: "flagged" }),
      vessel(9600009, { dwt: 41000 }),
    ] as Row[],
    vessel_mmsi_stubs: [
      { mmsi: 244000001, name: "RIVER BARGE 1", dwt: null, vessel_class: null, identity_confidence: "ais_discovered" },
      { mmsi: 244000002, name: "RIVER BARGE 2", dwt: 5000, vessel_class: null, identity_confidence: "inbox_corroborated" },
    ] as Row[],
    vessel_contacts: [
      { imo: 9600001, tenant_id: T, contact_id: C1, company_id: CO1, relation: "owns", access_kind: "direct_owner", sign: 1, disputed: false },
      { imo: 9600002, tenant_id: T, contact_id: C2, company_id: CO1, relation: "operates", access_kind: "direct_owner", sign: 1, disputed: true },
      { imo: 9600003, tenant_id: T, contact_id: C3, company_id: CO1, relation: "owns", access_kind: "direct_owner", sign: 1, disputed: false },
      { imo: 9600004, tenant_id: T, contact_id: null, company_id: CO_REG, relation: "owns", access_kind: "registry_only", sign: 1, disputed: false },
      { imo: 9600005, tenant_id: T, contact_id: C3, company_id: CO_REG, relation: "brokers", access_kind: "via_broker", sign: 1, disputed: false },
      { imo: 9600007, tenant_id: T, contact_id: C4, company_id: CO2, relation: "owns", access_kind: "direct_owner", sign: 1, disputed: false },
      { imo: 9600009, tenant_id: T, contact_id: C5, company_id: CO3, relation: "owns", access_kind: "direct_owner", sign: 1, disputed: false },
      // a negative edge — the counterparty's own denial: never a lane (sign > 0 stands)
      { imo: 9600008, tenant_id: T, contact_id: C1, company_id: CO1, relation: "owns", access_kind: "direct_owner", sign: -1, disputed: false },
    ] as Row[],
    contacts: [
      { id: C1, tenant_id: T, company_id: CO1, name: "Elena Owner", channel_ids: { wa: [{ v: "+306900001", type: "mobile" }], email: [{ v: "elena@owner.co" }] }, reply_status: "confirmed", confirmation_evidence: { verdict: "confirmed", quoted_line: "yes, we own her — what cargo do you have?", at: "2026-08-20T10:00:00.000Z" } },
      { id: C2, tenant_id: T, company_id: CO1, name: "Petros Ops", channel_ids: { email: [{ v: "ops@owner.co" }] }, reply_status: "pending", confirmation_evidence: null },
      { id: C3, tenant_id: T, company_id: CO_REG, name: "Broker Bob", channel_ids: { email: [{ v: "bob@broker.co" }] }, reply_status: "confirmed", confirmation_evidence: { verdict: "confirmed", quoted_line: "we broker her, happy to help", at: "2026-08-19T09:00:00.000Z" } },
      { id: C4, tenant_id: T, company_id: CO2, name: "Ghost Contact", channel_ids: {}, reply_status: null, confirmation_evidence: null },
      // the role mailbox on the hull's OWN subsidiary — sendable, name-less
      { id: C5, tenant_id: T, company_id: CO3, name: null, channel_ids: { email: [{ v: "info@co3.example" }] }, reply_status: null, confirmation_evidence: null },
      // the named human on the SISTER company — must outrank the role mailbox
      { id: C6, tenant_id: T, company_id: CO3S, name: "Maria Group", channel_ids: { wa: [{ v: "+306900006", type: "mobile" }], email: [{ v: "maria@co3s.example" }] }, reply_status: "confirmed", confirmation_evidence: { verdict: "confirmed", quoted_line: "speak to me about the whole fleet", at: "2026-08-21T08:00:00.000Z" } },
    ] as Row[],
    companies: [
      { id: CO1, tenant_id: T, name: "Owner Co", role: "shipowner", parent_group: null },
      { id: CO2, tenant_id: T, name: "Ghost Maritime", role: "shipowner", parent_group: null },
      { id: CO3, tenant_id: T, name: "GroupCo Bulk", role: "operator", parent_group: CO3H },
      { id: CO3S, tenant_id: T, name: "GroupCo Sisters", role: "operator", parent_group: CO3H },
      { id: CO3H, tenant_id: T, name: "GroupCo Holdings", role: null, parent_group: null },
      { id: CO_REG, tenant_id: T, name: "Registry Names Ltd", role: null, parent_group: null },
    ] as Row[],
    outreach_log: [
      { id: O1, tenant_id: T, counterparty_id: CO1, contact_id: C1, imo: 9600001, cargo_order_id: null, status: "sent", sent_at: "2026-08-18T10:00:00.000Z", created_at: "2026-08-18T09:00:00.000Z" },
      { id: O2, tenant_id: T, counterparty_id: CO1, contact_id: C2, imo: 9600002, cargo_order_id: null, status: "sent", sent_at: "2026-08-17T10:00:00.000Z", created_at: "2026-08-17T09:00:00.000Z" },
      { id: O3, tenant_id: T, counterparty_id: CO1, contact_id: C3, imo: 9600003, cargo_order_id: null, status: "sent", sent_at: "2026-08-16T10:00:00.000Z", created_at: "2026-08-16T09:00:00.000Z" },
      { id: O5, tenant_id: T, counterparty_id: CO_REG, contact_id: C3, imo: 9600005, cargo_order_id: null, status: "sent", sent_at: "2026-08-15T10:00:00.000Z", created_at: "2026-08-15T09:00:00.000Z" },
      // the SISTER's live approach on a stem — the X48 one-approach-per-group
      // display keys on this row (the pick lands on CO3S, the sister is CO3)
      { id: O9, tenant_id: T, counterparty_id: CO3, contact_id: C5, imo: 9600009, cargo_order_id: ORDER_1, status: "sent", sent_at: "2026-08-14T10:00:00.000Z", created_at: "2026-08-14T09:00:00.000Z" },
    ] as Row[],
    message_receipts: [
      { outreach_id: O1, tenant_id: T, kind: "delivered" },
      { outreach_id: O1, tenant_id: T, kind: "opened" },
    ] as Row[],
    vessel_ownership: [
      { imo: 9600001, registered_owner: "Owner Co SPV", commercial_manager: "Owner Co", operator: null, ism_manager: null, web_listed_operator: null, source_tier: "registry", as_of: "2024-01-01T00:00:00.000Z", fetched_at: "2024-01-01T00:00:00.000Z" },
      { imo: 9600002, registered_owner: "Owner Co Two", commercial_manager: "Owner Co", operator: null, ism_manager: null, web_listed_operator: null, source_tier: "web_resolution", as_of: "2026-08-01T00:00:00.000Z", fetched_at: "2026-08-01T00:00:00.000Z" },
    ] as Row[],
  };
}

const BAND_35_45: Partial<CatalogFilters> = { dwtMin: 35000, dwtMax: 45000 };

/* ───────────────── the acceptance filter (X54.5) ───────────────── */

test("X54.5: '35–45k DWT, direct owner lane, replied' returns exactly the right hulls", async () => {
  const { db } = catalogDb(fixtureTables());
  const page = await fetchCatalogPage(db, {
    tenantId: T, limit: 50, now: NOW,
    filters: { ...BAND_35_45, lane: "direct_owner", response: "replied" },
  });
  assert.deepEqual(page.rows.map((r) => r.imo), [9600001, 9600009],
    "V1 (named human, confirmed, live) and V9 (the group's named human, confirmed, live) — and nothing else: " +
    "V2 is pending, V3 is out of band, V4 is registry-only, V5 is a broker, V7 is company-known, V8 has no lane");

  const v1 = page.rows.find((r) => r.imo === 9600001)!;
  assert.equal(v1.lane.kind, "direct_owner");
  assert.equal(v1.lane.live, true);
  assert.equal(v1.lane.pick?.name, "Elena Owner");
  assert.equal(v1.response_bucket, "replied");
  // the evidence quote is one click away — it rides the row
  assert.equal(v1.lane.response_evidence?.quoted_line, "yes, we own her — what cargo do you have?");
  assert.match(viewSrc, /response_evidence\.quoted_line/, "the view renders the quote on the click-through");

  const v9 = page.rows.find((r) => r.imo === 9600009)!;
  assert.equal(v9.lane.pick?.name, "Maria Group", "the GROUP's named human, not the hull's role mailbox");
  assert.equal(v9.lane.pick?.via_group, true);
});

test("X54.1: registry_only renders 'registry name only, NO lane' and never a channel; broker lanes are visibly distinct", async () => {
  const { db } = catalogDb(fixtureTables());
  const page = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW });
  const byImo = new Map(page.rows.map((r) => [r.imo, r]));

  const v4 = byImo.get(9600004)!;
  assert.equal(v4.lane.kind, "registry_only");
  assert.equal(v4.lane.live, false, "registry knowledge is not access (X32) — never a live lane");
  assert.equal(v4.lane.pick, null, "no pick, no contact, no channel");
  assert.match(viewSrc, /registry name only — no lane/, "the render says exactly that");
  assert.match(viewSrc, /never a phone\/email rendered from it|no lane, no channel/, "the title states the no-channel rule");

  const v5 = byImo.get(9600005)!;
  assert.equal(v5.lane.kind, "via_broker");
  assert.equal(v5.lane.live, true);
  assert.equal(v5.response_bucket, "replied", "the broker ANSWERED — the state rides the lane regardless of kind");
  // visually distinct in the render: the owner lane is green, the broker lane copper
  assert.match(viewSrc, /chip good"[^>]*title="a contact on an owns\/operates link[\s\S]*?owner direct/, "owner direct = good chip");
  assert.match(viewSrc, /chip copper"[^>]*title="reached through a broker[\s\S]*?via broker/, "via broker = copper chip, never green");

  const v7 = byImo.get(9600007)!;
  assert.equal(v7.lane.kind, "company_known", "a company link with no reachable person (X42.33e)");
  assert.equal(v7.lane.live, false);
  assert.match(viewSrc, /company known — no reachable person/, "visibly weaker than a named human with a live channel");

  const v8 = byImo.get(9600008)!;
  assert.equal(v8.lane.kind, "none");
  assert.equal(v8.sanctions_status, "flagged", "the CACHED state renders…");
  assert.ok(!catalogSrc.includes("lib/sanctions"), "…and the catalog NEVER triggers a screening (X42.35a)");

  // the disputed flag is honoured — read AND shown, never dropped (X39.4)
  const v2 = byImo.get(9600002)!;
  assert.equal(v2.lane.disputed, true);
  assert.match(viewSrc, />disputed</, "the row carries the disputed chip");
});

test("X54.2: the response buckets — replied / contacted-no-reply / never approached, with the receipts honesty note", async () => {
  const { db } = catalogDb(fixtureTables());
  const page = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW });
  const byImo = new Map(page.rows.map((r) => [r.imo, r]));

  assert.equal(byImo.get(9600001)!.response_bucket, "replied");
  assert.equal(byImo.get(9600001)!.lane.receipts.best, "opened", "the rollup: sent → delivered → real_open → replied");
  assert.equal(byImo.get(9600001)!.lane.receipts.has_rows, true);

  const v2 = byImo.get(9600002)!;
  assert.equal(v2.response_bucket, "contacted_no_reply");
  assert.equal(v2.lane.response_state, "pending");
  assert.equal(v2.lane.receipts.has_rows, false);
  assert.match(v2.lane.receipts.note ?? "", /cannot distinguish undelivered from ignored/,
    "X54.4: until receipts flow, the column SAYS the two cannot be told apart");
  assert.match(viewSrc, /cannot distinguish undelivered from ignored/, "the honesty is rendered, not just computed");

  assert.equal(byImo.get(9600008)!.response_bucket, "never_approached");
  assert.equal(byImo.get(9600004)!.response_bucket, "never_approached", "a registry-only hull has no lane to approach");
});

/* ───────────────── the funnel + the footer ───────────────── */

test("X54.2/X46.7: the funnel sums, the dwt-unknown bucket counts, the null-rate footer matches a hand count", async () => {
  const { db } = catalogDb(fixtureTables());
  const page = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW });
  const f = page.funnel;

  assert.equal(f.total, 11, "9 registry hulls + 2 stub-lane hulls");
  assert.equal(f.in_band, 11, "no band set — everything is in");
  assert.equal(f.dwt_unknown, 2, "V6 + stub 244000001 — the named bucket, never silently dropped");
  // lanes: V1, V2, V3, V9 direct; V5 broker; V7 company-known ⇒ 6 with lane.
  // registry_only (V4) is NOT a lane; V6/V8 carry nothing; stubs never do.
  assert.equal(f.with_lane, 6);
  // live = lane ∧ sendable channel: V1, V2, V3, V5, V9 (V7's contact has none)
  assert.equal(f.with_live_channel, 5);
  // replied = lane ∧ live ∧ confirmed: V1, V5 (broker), V9, V3 — V3's 50k dwt
  // is IN the unfiltered band
  assert.equal(f.replied, 4);
  assert.equal(f.replied_off_live, 0, "no confirmed contact on a dead lane in this fixture");
  // nested: replied ≤ live ≤ lane ≤ band — the stages sum
  assert.ok(f.replied <= f.with_live_channel && f.with_live_channel <= f.with_lane && f.with_lane <= f.in_band);
  // the footer: 11 hulls in band, 7 carry a positive edge (incl. registry_only
  // V4) ⇒ 4 carry none (V6, V8, the two stubs). Hand SQL: 11 − 7 = 4.
  assert.equal(f.hulls_without_contacts, 4);
  assert.equal(f.graph_capped, false);

  // the funnel restates itself for the banded view: 35–45k with the unknown
  // bucket ON — V3 (50k) drops out, and its confirmed lane leaves the count
  const banded = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: BAND_35_45 });
  assert.equal(banded.funnel.in_band, 9, "7 banded registry hulls + the null-dwt V6 + the null-dwt stub (toggle on) — stub 244000002 is out of band");
  assert.equal(banded.funnel.replied, 3, "V1, V5, V9 — V3's answer is out of band and leaves the count");
  assert.equal(banded.funnel.hulls_without_contacts, 3, "V6 + V8 + stub 244000001");

  // toggle OFF: null-DWT hulls leave the band entirely
  const noUnknown = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { ...BAND_35_45, includeDwtUnknown: false } });
  assert.equal(noUnknown.funnel.in_band, 7, "V6 and stub 244000001 are OUT when the toggle is off");
  assert.ok(noUnknown.rows.every((r) => r.dwt != null), "no null-dwt hull rides the page");
  assert.equal(noUnknown.funnel.dwt_unknown, 2, "the bucket is still COUNTED when hidden — named, never silent");

  assert.match(viewSrc, /dwt unknown:/, "the toggle chip carries the bucket count");
  assert.match(viewSrc, /hulls carry no vessel_contacts row/, "the null-rate footer renders");
});

/* ───────────────── the group plane (X48) ───────────────── */

test("X48: a named+mobile human on a SISTER company outranks the role mailbox on the hull's own subsidiary", async () => {
  const { db } = catalogDb(fixtureTables());
  const page = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW });
  const v9 = page.rows.find((r) => r.imo === 9600009)!;

  // the hull's own edge carries C5 — sendable but name-less (role mailbox).
  // The group's surface carries C6 (named + mobile + email, rank 0) on the
  // sister CO3S. The pick rides pickGroupContact verbatim.
  assert.equal(v9.lane.pick?.contact_id, C6);
  assert.equal(v9.lane.pick?.rank_label, "named+mobile+email");
  assert.equal(v9.lane.pick?.company_id, CO3S, "the pick routes to the sister and SAYS so");
  assert.equal(v9.lane.pick?.company_name, "GroupCo Sisters");
  assert.equal(v9.lane.live, true);
  assert.equal(v9.lane.response_state, "confirmed", "the group contact's verdict lands on the lane");

  // the machinery is reused, never reimplemented
  assert.match(catalogSrc, /pickGroupContact/, "the pick is groups.ts's own");
  assert.match(catalogSrc, /contactSendable/, "the liveness wall is lanes.ts's own");
  assert.match(viewSrc, /group pick/, "the row says when the pick rode the group");
});

test("X48 rule 4b: the sister-approach marker rides evaluateGuardrails verbatim", async () => {
  const { db } = catalogDb(fixtureTables());
  const page = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW });
  const v9 = page.rows.find((r) => r.imo === 9600009)!;

  assert.ok(v9.lane.sister_approach, "CO3 — a sister of the picked CO3S — carries a live approach on ORDER_1");
  assert.match(v9.lane.sister_approach!, /one approach per group per order \(X48\)/, "the guardrail's own reason, word for word");
  assert.match(v9.lane.sister_approach!, /CO3|c0ffee03/, "the sister is NAMED, never a silent drop");

  // and a hull whose group carries NO sister approach stays clean
  const v1 = page.rows.find((r) => r.imo === 9600001)!;
  assert.equal(v1.lane.sister_approach, null);

  assert.match(catalogSrc, /evaluateGuardrails/, "the check is the guardrail itself, not a copy");
  assert.match(viewSrc, /sister approach open/, "the row displays the marker");
});

/* ───────────────── keyset pagination past 1,000 hulls (X47.0b) ───────────────── */

test("X54.3/X47.0b: keyset pagination walks a 1,100-hull registry plus the stub lane — no OFFSET, no overlap, no gap", async () => {
  const vessels: Row[] = [];
  for (let i = 0; i < 1100; i++) {
    vessels.push(vessel(9000000 + i, { dwt: i % 10 === 0 ? null : 30000 + i }));
  }
  const stubs: Row[] = [];
  for (let i = 0; i < 60; i++) {
    stubs.push({ mmsi: 244100000 + i, name: `BARGE ${i}`, dwt: 4000 + i, vessel_class: null, identity_confidence: "ais_discovered" });
  }
  const { db, queries } = catalogDb({ ...fixtureTables(), vessels, vessel_mmsi_stubs: stubs });

  const seen: string[] = [];
  let cursor: CatalogCursor | null = null;
  let pages = 0;
  for (;;) {
    const page = await fetchCatalogPage(db, { tenantId: T, limit: 200, now: NOW, cursor });
    pages++;
    for (const r of page.rows) {
      assert.ok(!seen.includes(r.key), `row ${r.key} appeared twice — the cursor clause lost or duplicated rows`);
      seen.push(r.key);
    }
    if (!page.next_cursor) break;
    assert.ok(page.rows.length > 0, "a page with a cursor must not be empty — that is how catalogs stall");
    cursor = page.next_cursor;
    assert.ok(pages < 20, "pagination did not terminate — the cursor is not advancing");
  }
  assert.equal(seen.length, 1160, `every hull seen exactly once across ${pages} pages — the 1,000-row cap class stays dead`);
  assert.equal(pages, 6, "1160 hulls at 200/page");
  // vessels phase first (imo ASC), then the stub lane (mmsi ASC)
  assert.ok(seen.slice(0, 1100).every((k, i) => k === `imo:${9000000 + i}`), "the registry walks imo ASC, fully, before the stubs");
  assert.ok(seen.slice(1100).every((k, i) => k === `mmsi:${244100000 + i}`), "then the stub lane walks mmsi ASC");
  // and the stub rows carry their identity claim, unlaundered (its own
  // harness, so this read's queries don't pollute the cursor assertions below)
  const dbg = catalogDb({ ...fixtureTables(), vessels, vessel_mmsi_stubs: stubs });
  const stubPage = await fetchCatalogPage(dbg.db, { tenantId: T, limit: 200, now: NOW, cursor: { imo: 9001099 } });
  assert.equal(stubPage.rows[0].identity_confidence, "ais_discovered");
  assert.equal(stubPage.rows[0].imo, null, "a stub is never laundered into a registry-confirmed row");

  // every paginated PAGE read after the first carried the cursor clause (the
  // page reads are the ordered ones — the graph's edge-dwt read shares the
  // vessels table and carries no cursor)
  const vesselReads = queries.filter((q) => q.table === "vessels" && !q.head && q.order != null);
  const stubReads = queries.filter((q) => q.table === "vessel_mmsi_stubs" && !q.head && q.order != null);
  for (const [i, q] of vesselReads.entries()) {
    if (i === 0) continue;
    assert.ok(q.filters.some((f) => f[0] === "gt" && f[1] === "imo"), "a paginated vessels read carries imo > cursor");
  }
  for (const q of stubReads.slice(1)) {
    assert.ok(q.filters.some((f) => f[0] === "gt" && f[1] === "mmsi"), "a paginated stub read carries mmsi > cursor");
  }
  assert.ok(!catalogSrc.includes(".range("), "no OFFSET/range pagination on the catalog");
});

test("X54: a cursor survives the wire round-trip; malformed cursors are rejected, never guessed", () => {
  assert.deepEqual(decodeCatalogCursor(encodeCatalogCursor({ imo: 9600001 })), { imo: 9600001 });
  assert.deepEqual(decodeCatalogCursor(encodeCatalogCursor({ mmsi: 244000001 })), { mmsi: 244000001 });
  assert.equal(decodeCatalogCursor("not-base64!!!"), null);
  assert.equal(decodeCatalogCursor(Buffer.from('{"imo":"9600001"}').toString("base64url")), null, "a string where a number belongs is rejected");
  assert.equal(decodeCatalogCursor(Buffer.from("{}").toString("base64url")), null, "a cursor naming no phase is rejected");
  assert.equal(decodeCatalogCursor(""), null);
  assert.equal(decodeCatalogCursor(null), null);
  // the route turns a bad cursor into a 400, not a silent first page
  assert.match(routeSrc, /status: 400/);
  assert.match(routeSrc, /decodeCatalogCursor/);
});

/* ───────────────── the filters push down to SQL (X54.3) ───────────────── */

test("X54.2/3: lane and response filters resolve to IMO sets and constrain the hull query — no client-side sieving", async () => {
  const tables = fixtureTables();
  const { db, queries } = catalogDb(tables);

  // has_lane: V1, V2, V3, V5, V7, V9 (registry_only V4 is NOT a lane)
  const hasLane = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { lane: "has_lane" } });
  assert.deepEqual(hasLane.rows.map((r) => r.imo).sort(), [9600001, 9600002, 9600003, 9600005, 9600007, 9600009]);

  // no_lane: everything else — V4 (registry-only), V6, V8, and the stubs
  const noLane = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { lane: "no_lane" } });
  assert.deepEqual(noLane.rows.map((r) => r.key).sort(), ["imo:9600004", "imo:9600006", "imo:9600008", "mmsi:244000001", "mmsi:244000002"]);
  const noLaneReads = queries.filter((q) => q.table === "vessels" && !q.head && q.filters.some((f) => f[0] === "not"));
  assert.ok(noLaneReads.length > 0, "no_lane pushes down as SQL not.in — the capped window is never sieved client-side");

  // lane kind: registry_only isolates V4; company_known isolates V7
  const regOnly = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { lane: "registry_only" } });
  assert.deepEqual(regOnly.rows.map((r) => r.imo), [9600004]);
  const companyKnown = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { lane: "company_known" } });
  assert.deepEqual(companyKnown.rows.map((r) => r.imo), [9600007]);

  // response buckets as filters
  const replied = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { response: "replied" } });
  assert.deepEqual(replied.rows.map((r) => r.imo).sort(), [9600001, 9600003, 9600005, 9600009]);
  const noReply = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { response: "contacted_no_reply" } });
  assert.deepEqual(noReply.rows.map((r) => r.imo), [9600002]);
  const neverApproached = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { response: "never_approached" } });
  assert.deepEqual(neverApproached.rows.map((r) => r.key).sort(),
    ["imo:9600004", "imo:9600006", "imo:9600007", "imo:9600008", "mmsi:244000001", "mmsi:244000002"],
    "no outreach row on the lane — V7's company-known hull was never written to either");

  // the DWT band is SQL: the PAGE reads carried gte/lte, never a client sieve
  // (the page reads are the ordered ones — the graph's edge-dwt read shares
  // the table and must not confuse this assertion)
  queries.length = 0;
  await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { ...BAND_35_45, includeDwtUnknown: false } });
  const bandReads = queries.filter((q) => q.table === "vessels" && !q.head && q.order != null);
  assert.ok(bandReads.length > 0 && bandReads.every((q) =>
    q.filters.some((f) => f[0] === "gte" && f[1] === "dwt" && f[2] === 35000) &&
    q.filters.some((f) => f[0] === "lte" && f[1] === "dwt" && f[2] === 45000) &&
    !q.filters.some((f) => f[0] === "or")),
    "band + toggle-off is gte/lte only — dwt.gte.N excludes NULLs in SQL, so the bucket is out");

  queries.length = 0;
  await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: { includeDwtUnknown: false } });
  const unbandedOff = queries.filter((q) => q.table === "vessels" && !q.head && q.order != null);
  assert.ok(unbandedOff.length > 0 && unbandedOff.every((q) => q.filters.some((f) => f[0] === "not" && f[1] === "dwt")),
    "NO band + toggle-off is not.is.null — the bucket is excluded in SQL, not sieved");

  queries.length = 0;
  await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW, filters: BAND_35_45 });
  const bandWithUnknown = queries.filter((q) => q.table === "vessels" && !q.head && q.order != null);
  assert.ok(bandWithUnknown.length > 0 && bandWithUnknown.every((q) => q.filters.some((f) => f[0] === "or" && /dwt\.is\.null,and\(dwt\.gte\.35000,dwt\.lte\.45000\)/.test(String(f[1])))),
    "band + toggle-on is the or-clause: null OR in-band — the bucket is never silently dropped");
});

/* ───────────────── ownership context (X42.15/X39.2) ───────────────── */

test("X54.1: ownership slots carry source tier + as_of, and a stale registry read is LABELLED", async () => {
  const { db } = catalogDb(fixtureTables());
  const page = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW });
  const byImo = new Map(page.rows.map((r) => [r.imo, r]));

  const v1 = byImo.get(9600001)!.ownership!;
  assert.equal(v1.registered_owner, "Owner Co SPV", "the role-partitioned slot, not a flattened 'owner'");
  assert.equal(v1.commercial_manager, "Owner Co");
  assert.equal(v1.source_tier, "registry");
  assert.equal(v1.stale, true, "a 2024 registry read is labelled stale, not trusted");

  const v2 = byImo.get(9600002)!.ownership!;
  assert.equal(v2.source_tier, "web_resolution", "the 0b/0c ladder's tier is shown as itself");
  assert.equal(v2.stale, false);

  assert.equal(byImo.get(9600008)!.ownership, null, "no record on file — an honest null");
  assert.match(viewSrc, /stale registry read/, "the label renders");
});

/* ───────────────── the stub lane (X13.2) ───────────────── */

test("X54.1/X13.2: stub hulls ride the catalog WITH their permanent identity claim", async () => {
  const { db } = catalogDb(fixtureTables());
  const page = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW });
  const s1 = page.rows.find((r) => r.mmsi === 244000001)!;
  assert.equal(s1.identity_confidence, "ais_discovered", "the permanent flag, shown");
  assert.equal(s1.lane.kind, "none", "an MMSI-only identity never carries a registry lane");
  assert.equal(s1.dwt, null);
  assert.match(viewSrc, /AIS claim · /, "the render flags the claim");
  assert.match(viewSrc, /[Nn]ever laundered/, "the laundering ban is stated where it renders");
});

/* ───────────────── loud errors (X47.0a) ───────────────── */

test("X54/X47.0a: a PostgREST error fails LOUDLY — never an empty 200", async () => {
  const { db } = catalogDb(fixtureTables(), { errors: { vessel_contacts: { message: "permission denied for table vessel_contacts" } } });
  await assert.rejects(
    fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW }),
    /catalog edge read: permission denied/,
    "the error is captured and thrown with its message",
  );

  const { db: db2 } = catalogDb(fixtureTables(), { errors: { vessels: { message: "vessels blew up" } } });
  await assert.rejects(
    fetchCatalogPage(db2, { tenantId: T, limit: 50, now: NOW }),
    /catalog (vessels|edge-dwt) read: vessels blew up/,
    "whichever vessels read hits the error first, it is captured with its message",
  );

  // the route turns the throw into a loud 500 with the message, and logs it
  assert.match(routeSrc, /status: 500/);
  assert.match(routeSrc, /console\.error/);
  assert.doesNotMatch(routeSrc, /rows: \[\]/, "no empty-200 swallow — an error path never fabricates an empty catalog");

  // and fakeSupabase — which validates every selected column against the
  // migrations — accepts the whole read path: no select names a column the
  // table does not have (the production failure that stub exists to catch)
  const fake = fakeSupabase(fixtureTables() as never);
  const page = await fetchCatalogPage(fake.db, { tenantId: T, limit: 50, now: NOW });
  assert.ok(page.rows.length > 0, "the full read path executes on the schema-checked stub");
});

/* ───────────────── read-path purity + the enrich proposal (X54.3/4) ───────────────── */

test("X54.3/4: the catalog writes nothing, screens nothing, and PROPOSES enrichment without firing it", () => {
  assert.ok(!catalogSrc.includes(".insert(") && !catalogSrc.includes(".update(") && !catalogSrc.includes(".upsert(") && !catalogSrc.includes(".delete("),
    "read-path only — no writer hides in the read model");
  // comments stripped first — the doctrine PROSE names the rule; the CODE
  // must never call the screening plane
  const catalogCode = catalogSrc.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  assert.ok(!catalogCode.includes("lib/sanctions") && !catalogCode.includes("screening") && !catalogCode.includes("screenVessel"),
    "sanctions render from the cached column; a screen is never triggered from here");
  assert.match(viewSrc, /Propose enrichment \(X40\.12 ladder\)/, "the no-lane row offers the ladder…");
  assert.match(viewSrc, /nothing was fired/, "…as a priced PROPOSAL riding the adjudication gates — the catalog creates no contacts itself");
  // and the proposal is a flag/toast, not a fetch: no POST hides in the view
  assert.ok(!/api\/(?!data\/vessel-catalog)[a-z-]+/.test(viewSrc.replace(/\/api\/data\/vessel-catalog/g, "")),
    "the view calls the catalog endpoint only — no writer endpoint");
});

/* ───────────────── the edge cap is stated, never hidden ───────────────── */

test("X54.3: a tenant graph at the read cap marks the funnel — lane stages become stated lower bounds", async () => {
  const tables = fixtureTables();
  // seed the graph at the cap: the edge read must report it
  for (let i = 0; i < CATALOG_EDGE_LIMIT + 1; i++) {
    tables.vessel_contacts.push({ imo: 9600001, tenant_id: T, contact_id: C1, company_id: CO1, relation: "owns", access_kind: "direct_owner", sign: 1, disputed: false });
  }
  const { db } = catalogDb(tables);
  const page = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW });
  assert.equal(page.funnel.graph_capped, true, "hitting the cap is a fact on the funnel");
  assert.match(viewSrc, /graph capped — lane counts are lower bounds/, "and the render says what it means");
});

/* ───────────────── the pure derivations, unit-pinned ───────────────── */

test("X54: dwtInBand mirrors the SQL the page emits — the funnel cannot disagree with the rows", () => {
  const band = { ...BAND_35_45, includeDwtUnknown: true } as CatalogFilters;
  assert.equal(dwtInBand(38000, band), true);
  assert.equal(dwtInBand(34000, band), false);
  assert.equal(dwtInBand(46000, band), false);
  assert.equal(dwtInBand(null, band), true, "the bucket rides a banded view when the toggle is on");
  assert.equal(dwtInBand(null, { ...band, includeDwtUnknown: false }), false);
  assert.equal(dwtInBand(null, { ...band, dwtMin: null, dwtMax: null }), true, "no band + toggle on: everything is in");
  assert.equal(dwtInBand(null, { ...band, dwtMin: null, dwtMax: null, includeDwtUnknown: false }), false);
});

test("X54: imoConstraint combines lane ∧ response — intersections, differences and unions land in SQL", async () => {
  const { db } = catalogDb(fixtureTables());
  // build the graph once via a page read, then exercise the pure constraint
  const page = await fetchCatalogPage(db, { tenantId: T, limit: 50, now: NOW });
  assert.ok(page.rows.length > 0);
  const { loadLaneGraph } = await import("../lib/vessels/catalog");
  const graph: LaneGraph = await loadLaneGraph(db, T);

  const direct = imoConstraint(graph, { dwtMin: null, dwtMax: null, includeDwtUnknown: true, lane: "direct_owner", response: "any" });
  assert.deepEqual([...(direct?.include ?? [])].sort(), [9600001, 9600002, 9600003, 9600009]);

  const directReplied = imoConstraint(graph, { dwtMin: null, dwtMax: null, includeDwtUnknown: true, lane: "direct_owner", response: "replied" });
  assert.deepEqual([...(directReplied?.include ?? [])].sort(), [9600001, 9600003, 9600009],
    "lane ∩ response is an intersection — V3 is a confirmed direct-owner lane too (only the BAND excluded it in the acceptance test)");

  const noLaneNever = imoConstraint(graph, { dwtMin: null, dwtMax: null, includeDwtUnknown: true, lane: "no_lane", response: "never_approached" });
  assert.ok(noLaneNever?.exclude, "no_lane ∧ never_approached is a UNION of exclusions — not.in, pushed down");
  for (const imo of [9600001, 9600002, 9600003, 9600005, 9600007, 9600009]) {
    assert.ok(noLaneNever.exclude!.has(imo), `${imo} carries a lane or an approach — excluded`);
  }

  // and the pure lane derivation + bucket agree with the page rows
  const lane = laneForHull(9600001, graph);
  assert.equal(lane.kind, "direct_owner");
  assert.equal(responseBucket(lane), "replied");
});

/* ───────────────── placement + wiring ───────────────── */

test("X54: the catalog is wired into the desk surface — nav entry, view, and the API route", () => {
  const shellSrc = readFileSync(new URL("../components/Shell.tsx", import.meta.url), "utf8");
  const pageSrc = readFileSync(new URL("../app/app/page.tsx", import.meta.url), "utf8");
  assert.match(shellSrc, /"vessels"/, "the view key exists");
  assert.match(shellSrc, /name="link" \/> Vessels/, "the rail entry exists (link = the contact-lane graph; ship is the tonnage board)");
  assert.match(shellSrc, />Vessels</, "the mobile-nav entry exists");
  assert.match(pageSrc, /VesselsView/, "the view renders");
  assert.match(routeSrc, /authenticateRead/, "the route is JWT→RLS scoped");
  assert.match(routeSrc, /from\("users"\)/, "the tenant is proven by the caller's users row");
  assert.match(viewSrc, /keyset pages/, "the window is stated (X54.3)");
  // import discipline: no .ts suffixes, no top-level await in the new modules
  for (const [name, src] of [["catalog", catalogSrc], ["route", routeSrc], ["view", viewSrc]] as const) {
    assert.ok(!/from\s+"[^"]*\.ts"/.test(src), `${name}: import paths never end in .ts`);
    assert.ok(!/^await /m.test(src.replace(/ {2,}/g, " ")), `${name}: no top-level await (tsx emits CJS)`);
  }
});
