/**
 * X42.33 QUALITY LOOP — the bug bounty's confirmed findings, pinned so they
 * cannot come back. Each test names the defect it replaces.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { marketImpliedIdea } from "../lib/engine/matching/implied-idea";
import { countryPortMap, loadCountryPorts, __resetCountryPortsCache } from "../lib/engine/matching/geo-match";

type Row = Record<string, unknown>;

function fakeDb(tables: Record<string, Row[]>, spy?: { reads: string[] }) {
  return {
    from(table: string) {
      spy?.reads.push(table);
      const rows = tables[table] ?? [];
      const eqs: [string, unknown][] = [];
      const ins: [string, unknown[]][] = [];
      const notNull: string[] = [];
      let rangeFrom = 0, rangeTo = Infinity;
      const b: Record<string, unknown> = {};
      const chain = () => b;
      b.select = () => chain();
      b.eq = (c: string, v: unknown) => { eqs.push([c, v]); return chain(); };
      b.gte = () => chain();
      b.in = (c: string, v: unknown[]) => { ins.push([c, v]); return chain(); };
      b.not = (c: string) => { notNull.push(c); return chain(); };
      b.order = () => chain();
      b.limit = () => chain();
      b.range = (a: number, z: number) => { rangeFrom = a; rangeTo = z; return chain(); };
      const run = () => {
        let out = rows.filter((r) =>
          eqs.every(([c, v]) => r[c] === v) &&
          ins.every(([c, v]) => v.includes(r[c])) &&
          notNull.every((c) => r[c] != null));
        if (rangeTo !== Infinity) out = out.slice(rangeFrom, rangeTo + 1);
        return { data: out, error: null };
      };
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve(run()).then(ok);
      return b;
    },
  } as unknown as SupabaseClient;
}

const T = "tenant-a";
const NOW = new Date("2026-08-07T12:00:00Z");
const CP = countryPortMap([
  { unlocode: "MAJFL", country: "MA" }, { unlocode: "EGALY", country: "EG" },
]);
const BASE = { tenant_id: T, load_port: "MAJFL", load_text: "Morocco", disch_text: "Egypt", countryPorts: CP, now: NOW };

const q = (rate: number, extra: Row = {}): Row => ({
  tenant_id: T, fact_type: "quote", quarantined: false,
  observed_at: new Date(NOW.getTime() - 2 * 86_400_000).toISOString(),
  payload: { indicated_rate: rate, indicated_rate_unit: "usd_per_mt", disch_port: "Egypt", ...extra },
});

test("BOUNTY 1: `value` is only a TONNAGE when the unit says tonnes", async () => {
  // The fact schema has no qty_mt: quantity rides the generic {value, unit}
  // pair. Reading `value` blind meant any number parked there — a rate, a
  // draft — became a parcel size and silently distorted or dropped the quote.
  const withRateInValue = fakeDb({
    // `value: 67` with unit null is NOT 67 tonnes; treating it as a 67 t
    // parcel against a 60,000 t order is a 895x ratio → the quote vanishes
    evidence: [q(65, { value: 67, unit: null }), q(67, { value: 67, unit: null })],
    market_benchmarks: [],
  });
  const r = (await marketImpliedIdea(withRateInValue, { ...BASE, order_qty_mt: 60_000 }))!;
  assert.ok(r, "the quotes survive — an untyped `value` is not a tonnage");
  assert.equal(r.n_quotes, 2);

  const realTonnes = fakeDb({
    evidence: [q(65, { value: 60_000, unit: "mt" }), q(95, { value: 5_000, unit: "mt" })],
    market_benchmarks: [],
  });
  const r2 = (await marketImpliedIdea(realTonnes, { ...BASE, order_qty_mt: 60_000 }))!;
  assert.equal(r2.n_quotes, 1, "a STATED 5,000 mt parcel is correctly out of band");
  assert.match(r2.basis, /out-of-band/);
});

test("BOUNTY 2: a vault row in a DIFFERENT BASIN never prices the board", async () => {
  // X41.5, literally: a Rotterdam price never answers an Istanbul query.
  // `retrieve` returns a nearest hit at up to 3 deltas and names them — but
  // naming a geography delta does not make the trade comparable.
  const elsewhere = {
    tenant_id: T, state: "active", source: "Armada", source_type: "index", unit: "$/mt",
    value_lo: 44, value_hi: 48, effective_from: "2026-08-01", effective_to: "2026-08-06",
    load_basin: "ua_danube", discharge_basin: "cvb", segment: "unspecified",
    parcel_band: "unspecified", cargo: "unspecified", war_risk_regime: "unspecified", decay_class: "index",
  };
  const db = fakeDb({ evidence: [q(60)], market_benchmarks: [elsewhere] });
  const r = (await marketImpliedIdea(db, BASE))!;
  assert.equal(r.source, "quotes", "the Danube benchmark falls through — it is a different trade, not a near one");
  assert.equal(r.usd_mt, 60);
});

test("BOUNTY 3: wrong-unit quotes are COUNTED and reported, never silently dropped", async () => {
  const db = fakeDb({
    evidence: [
      q(60),
      { ...q(0), payload: { indicated_rate: 18000, indicated_rate_unit: "usd_per_day", disch_port: "Egypt" } },
      { ...q(0), payload: { indicated_rate: 90000, indicated_rate_unit: "lumpsum", disch_port: "Egypt" } },
    ],
    market_benchmarks: [],
  });
  const r = (await marketImpliedIdea(db, BASE))!;
  assert.equal(r.n_quotes, 1);
  assert.match(r.basis, /2 quote\(s\) excluded for unit/, "the desk sees '1 of 3', not a bare '1 quote agreed'");
  assert.match(r.basis, /never converted implicitly/);
});

test("BOUNTY 4: the country map is read WHOLE and CACHED — no 2,000-row horizon", async () => {
  // The gazetteer is 17,525 rows; callers read it with .limit(2000), so the
  // country gate silently saw an eighth of the world.
  __resetCountryPortsCache();
  const many: Row[] = [];
  for (let i = 0; i < 2500; i++) many.push({ unlocode: `XX${String(i).padStart(3, "0")}`, country: "XX" });
  const spy = { reads: [] as string[] };
  const db = fakeDb({ ports: many }, spy);
  const { rows } = await loadCountryPorts(db);
  assert.equal(rows, 2500, "paging walks past any single-request ceiling");

  const before = spy.reads.length;
  await loadCountryPorts(db);
  assert.equal(spy.reads.length, before, "the second call inside the window costs ZERO round trips");
});

test("BOUNTY 5: raising a desk question INCREMENTS — an upsert would pin it at 1", () => {
  const migration = readFileSync(new URL("../supabase/migrations/0096_company_link_backfill.sql", import.meta.url), "utf8");
  assert.ok(migration.includes("create or replace function raise_desk_question"), "the ask goes through a function, not a blind upsert");
  assert.ok(/raised_count\s*=\s*desk_questions\.raised_count \+ 1/.test(migration),
    "a repeat raise is a real increment — 'asked three weeks running' is the signal a desk acts on");
  assert.ok(migration.includes("then 'open' else desk_questions.status end"),
    "an ANSWERED question that recurs re-opens; a DISMISSED one stays dismissed");
  const route = readFileSync(new URL("../app/api/workers/company-link-backfill/route.ts", import.meta.url), "utf8");
  assert.ok(route.includes('db.rpc("raise_desk_question"'), "the worker calls it");
  assert.ok(!route.includes('from("desk_questions").upsert'), "and the blind upsert is gone");
});

test("BOUNTY 6: the vault read narrows in SQL and confesses when it fills its window", () => {
  const src = readFileSync(new URL("../lib/engine/matching/implied-idea.ts", import.meta.url), "utf8");
  assert.ok(src.includes('.eq("unit", "$/mt")'), "the hard unit coordinate filters at the database");
  assert.ok(src.includes('.not("value_lo", "is", null)'), "text-grade rows never reach the arithmetic");
  assert.ok(/q\.in\("load_basin", \[lb, "unspecified"\]\)/.test(src), "geography narrows before the cap applies");
  assert.ok(src.includes("filled its"), "a filled window is reported — a cap the desk cannot see is a cap that lies");
});

// ─── ROUND 2 ────────────────────────────────────────────────────────────────

test("BOUNTY 7: an order that names NO basin cannot be priced by a basin-specific row", async () => {
  // The round-1 fix guarded a nearest hit whose DELTAS named a basin. But on
  // the query side "unspecified" is a WILDCARD, so coordDeltas skips it — a
  // ua_danube row came back as nearest with ZERO deltas and sailed through.
  // An order whose ports resolve to real ports names no basin, so this was
  // the COMMON case, not a corner.
  const danube = {
    tenant_id: T, state: "active", source: "Armada", source_type: "index", unit: "$/mt",
    value_lo: 44, value_hi: 48, effective_from: "2026-08-01", effective_to: "2026-08-06",
    load_basin: "ua_danube", discharge_basin: "cvb", segment: "unspecified",
    parcel_band: "unspecified", cargo: "unspecified", war_risk_regime: "unspecified", decay_class: "index",
  };
  // no load_text/disch_text → basinOf cannot name a basin
  const blind = { tenant_id: T, load_port: "MAJFL", disch_port: "EGALY", countryPorts: CP, now: NOW };
  const db = fakeDb({ evidence: [q(60)], market_benchmarks: [danube] });
  const r = await marketImpliedIdea(db, { ...blind, disch_text: "Egypt" });
  assert.equal(r?.source, "quotes", "an unnameable coordinate NARROWS permitted use — it never widens it");

  // and a row that names no basin either is still allowed to answer
  const agnostic = { ...danube, load_basin: "unspecified", discharge_basin: "unspecified" };
  const db2 = fakeDb({ evidence: [q(60)], market_benchmarks: [agnostic] });
  const r2 = await marketImpliedIdea(db2, { tenant_id: T, load_port: "MAJFL", countryPorts: CP, now: NOW });
  assert.equal(r2?.source, "vault", "a coordinate-agnostic benchmark answers a coordinate-agnostic question");
});

test("BOUNTY 8: the gazetteer paging refuses a PARTIAL map rather than returning one", async () => {
  __resetCountryPortsCache();
  // a backend that ignores `range` would hand back a full page forever
  const fullPage = () =>
    Promise.resolve({ data: Array.from({ length: 1000 }, (_, i) => ({ unlocode: `Z${i}`, country: "ZZ" })), error: null });
  const stuck = {
    from: () => ({ select: () => ({ order: () => ({ range: () => fullPage() }) }) }),
  };
  await assert.rejects(() => loadCountryPorts(stuck), /did not terminate/,
    "a runaway read throws rather than gating geography on a partial gazetteer");
  __resetCountryPortsCache();
});

test("BOUNTY 9: the backfill never CREATES a duplicate-domain company", () => {
  // companies has no unique constraint on domain and 16 domains in the live
  // book already hold two rows each. A company this pass duplicates is one it
  // will later refuse to link through (decideLink asks on an ambiguous
  // domain) — a create race would manufacture the very deadlock the ask
  // exists to resolve.
  const route = readFileSync(new URL("../app/api/workers/company-link-backfill/route.ts", import.meta.url), "utf8");
  assert.ok(route.includes("company re-check"), "the create path re-reads at the door, not off the pass-start index");
  assert.ok(/existing\.length > 1/.test(route), "and if it turned ambiguous meanwhile, it asks rather than picking");
  const recheck = route.indexOf("company re-check");
  const insert = route.indexOf('.from("companies")\n              .insert');
  assert.ok(recheck > 0 && insert > recheck, "the re-check happens BEFORE the insert");
});

// ─── ROUND 4 ────────────────────────────────────────────────────────────────

test("BOUNTY 12: the freshness label describes the SURVIVORS, not the pool", async () => {
  // as-of and "oldest N d" were taken from every quote in the tier, including
  // ones dropped as out-of-band. A dropped NEWEST quote therefore let the
  // basis advertise a currency the figure did not have — and staleness
  // labelling is the entire point of this producer.
  const day = 86_400_000;
  const at = (d: number) => new Date(NOW.getTime() - d * day).toISOString();
  const db = fakeDb({
    evidence: [
      // newest, but a 5,000 t coaster against a 60,000 t order → dropped
      { ...q(95, { value: 5_000, unit: "mt" }), observed_at: at(1) },
      // the ones that actually price it are 30 days old
      { ...q(60, { value: 58_000, unit: "mt" }), observed_at: at(30) },
      { ...q(62, { value: 61_000, unit: "mt" }), observed_at: at(30) },
    ],
    market_benchmarks: [],
  });
  const r = (await marketImpliedIdea(db, { ...BASE, order_qty_mt: 60_000 }))!;
  assert.equal(r.n_quotes, 2, "the coaster is out of band");
  assert.match(r.basis, /oldest 30 d/, "the age quoted is the surviving set's");
  assert.ok(!/oldest 1 d/.test(r.basis), "the dropped newest quote never lends its freshness");
  assert.equal(r.as_of?.slice(0, 10), at(30).slice(0, 10), "as-of is the newest SURVIVING quote");
});

test("BOUNTY 13: an available clean link beats an ambiguous one, whatever the array order", async () => {
  const { decideLink, indexByDomain: idxOf } = await import("../lib/discovery/company-link-backfill");
  const idx = idxOf([
    { id: "co-1", name: "Zygos MCS", domain: "zygosmcs.com" },
    { id: "co-2", name: "Zygos Maritime", domain: "zygosmcs.com" }, // ambiguous
    { id: "co-9", name: "TNS Shipping", domain: "tns-shipping.com" }, // clean
  ]);
  const base = { contact_id: "c", contact_name: "A Broker", msgs: 800, own_msgs: 800 };
  for (const domains of [["zygosmcs.com", "tns-shipping.com"], ["tns-shipping.com", "zygosmcs.com"]]) {
    const v = decideLink({ ...base, domains }, idx);
    assert.equal(v.action, "link", `order ${domains.join(",")}: a good link is not withheld because another domain is messy`);
    assert.equal(v.action === "link" && v.company_id, "co-9");
  }
  // and with ONLY the ambiguous domain it still asks
  assert.equal(decideLink({ ...base, domains: ["zygosmcs.com"] }, idx).action, "ask");
});
