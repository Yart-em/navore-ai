/**
 * X42.33(p) — the market-implied freight idea. The board is never unpriced
 * by default, but a derived number NEVER masquerades as an observation and
 * an unrelated pool never calls itself a route (X41.5's silent-proxy ban).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { marketImpliedIdea, deskIdea, IDEA_HALF_LIFE_D } from "../lib/engine/matching/implied-idea";
import { countryPortMap } from "../lib/engine/matching/geo-match";

type Row = Record<string, unknown>;

/** Chainable fake: eq / in / not / gte / order / limit / range, thenable. */
function fakeDb(tables: Record<string, Row[]>) {
  return {
    from(table: string) {
      const rows = tables[table] ?? [];
      const eqs: [string, unknown][] = [];
      const ins: [string, unknown[]][] = [];
      const notNull: string[] = [];
      const gtes: [string, unknown][] = [];
      let rangeFrom = 0, rangeTo = Infinity;
      const b: Record<string, unknown> = {};
      const chain = () => b;
      b.select = () => chain();
      b.eq = (c: string, v: unknown) => { eqs.push([c, v]); return chain(); };
      b.in = (c: string, v: unknown[]) => { ins.push([c, v]); return chain(); };
      b.not = (c: string) => { notNull.push(c); return chain(); };
      b.gte = (c: string, v: unknown) => { gtes.push([c, v]); return chain(); };
      b.order = () => chain();
      b.limit = () => chain();
      b.range = (a: number, z: number) => { rangeFrom = a; rangeTo = z; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        let out = rows.filter((r) =>
          eqs.every(([c, v]) => r[c] === v) &&
          ins.every(([c, v]) => v.includes(r[c])) &&
          notNull.every((c) => r[c] != null) &&
          gtes.every(([c, v]) => String(r[c]) >= String(v)));
        if (rangeTo !== Infinity) out = out.slice(rangeFrom, rangeTo + 1);
        return Promise.resolve({ data: out, error: null }).then(ok);
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

const T = "tenant-a";
const OTHER = "tenant-b";
const NOW = new Date("2026-08-07T12:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

const COUNTRY_PORTS = countryPortMap([
  { unlocode: "MAJFL", country: "MA" }, { unlocode: "MACAS", country: "MA" },
  { unlocode: "EGALY", country: "EG" }, { unlocode: "EGDAM", country: "EG" },
  { unlocode: "BRSSZ", country: "BR" }, { unlocode: "BRIGI", country: "BR" },
]);

const quote = (o: Partial<Row> & { rate: number }): Row => ({
  tenant_id: T,
  fact_type: "quote",
  quarantined: false,
  observed_at: o.observed_at ?? daysAgo(3),
  payload: {
    indicated_rate: o.rate,
    indicated_rate_unit: "usd_per_mt",
    load_port: o.load_port ?? null,
    disch_port: o.disch_port ?? null,
    // quantity rides the generic {value, unit} pair — the fact schema has
    // no qty_mt field, and reading `value` without its unit is BOUNTY 1
    ...(o.qty_mt != null ? { value: o.qty_mt, unit: "mt" } : {}),
  },
});

const BASE = {
  tenant_id: T,
  load_port: "MAJFL",
  load_text: "Morocco",
  disch_text: "Egypt",
  countryPorts: COUNTRY_PORTS,
  now: NOW,
};

test("X42.33(p): the DESK's own number wins and is labelled DESK", () => {
  const d = deskIdea(42);
  assert.equal(d.source, "desk");
  assert.equal(d.usd_mt, 42);
  assert.match(d.basis, /DESK number/);
  assert.match(d.basis, /always wins/);
});

test("X42.33(p): country-text quotes MATCH the order's area — the real payload shape", async () => {
  // production quotes carry load_port null and disch_port "Egypt": a
  // code.includes(text) compare (the first draft) never matched them
  const db = fakeDb({
    evidence: [quote({ rate: 65, disch_port: "Egypt" }), quote({ rate: 67, disch_port: "Egypt" })],
    market_benchmarks: [],
  });
  const r = (await marketImpliedIdea(db, BASE))!;
  assert.ok(r, "the Egypt quotes price an Egypt-discharge order");
  assert.equal(r.source, "quotes");
  assert.equal(r.match, "disch_area", "matched on the discharge AREA — and says so");
  assert.equal(r.n_quotes, 2);
  assert.match(r.basis, /same discharge area/);
  assert.match(r.basis, /never an observation/, "a derived idea never poses as a fact");
});

test("X42.33(p): an UNRELATED pool returns NULL — never an all-market median called 'same-route'", async () => {
  const db = fakeDb({
    evidence: [
      quote({ rate: 30, disch_port: "Brazil" }),
      quote({ rate: 31, disch_port: "Brazil" }),
      quote({ rate: 32, disch_port: "Brazil" }),
      quote({ rate: 33, disch_port: "Brazil" }),
    ],
    market_benchmarks: [],
  });
  assert.equal(await marketImpliedIdea(db, BASE), null,
    "four Brazil quotes are not a Morocco→Egypt route; the gap IS the answer (X41.5)");
});

test("X42.33(p): the read is TENANT-SCOPED — another desk's quotes never price this board", async () => {
  const db = fakeDb({
    evidence: [
      { ...quote({ rate: 200, disch_port: "Egypt" }), tenant_id: OTHER },
      { ...quote({ rate: 201, disch_port: "Egypt" }), tenant_id: OTHER },
    ],
    market_benchmarks: [{ tenant_id: OTHER, state: "active", unit: "$/mt", value_lo: 999, value_hi: 999, effective_from: "2026-08-01", effective_to: "2026-08-06", load_basin: "morocco", discharge_basin: "egypt", segment: "unspecified", parcel_band: "unspecified", cargo: "unspecified", war_risk_regime: "unspecified", source: "X", source_type: "index" }],
  });
  assert.equal(await marketImpliedIdea(db, BASE), null, "cross-tenant evidence is invisible");
});

test("X42.33(p): quarantined facts and non-$/mt units never enter the median", async () => {
  const db = fakeDb({
    evidence: [
      { ...quote({ rate: 500, disch_port: "Egypt" }), quarantined: true },
      { ...quote({ rate: 900, disch_port: "Egypt" }), payload: { indicated_rate: 900, indicated_rate_unit: "usd_per_day", disch_port: "Egypt" } },
      quote({ rate: 60, disch_port: "Egypt" }),
    ],
    market_benchmarks: [],
  });
  const r = (await marketImpliedIdea(db, BASE))!;
  assert.equal(r.n_quotes, 1, "only the clean $/mt quote counts");
  assert.equal(r.usd_mt, 60, "a $/day figure never converts implicitly into $/mt");
});

test("X42.33(p): staleness is WEIGHTED — a fresh quote outweighs an aged one, half-life named", async () => {
  const db = fakeDb({
    evidence: [
      quote({ rate: 60, disch_port: "Egypt", observed_at: daysAgo(1) }),
      quote({ rate: 61, disch_port: "Egypt", observed_at: daysAgo(1) }),
      quote({ rate: 20, disch_port: "Egypt", observed_at: daysAgo(42) }),
    ],
    market_benchmarks: [],
  });
  const r = (await marketImpliedIdea(db, BASE))!;
  assert.ok(r.usd_mt >= 60, `the 42-day-old outlier does not drag the median (got ${r.usd_mt})`);
  assert.match(r.basis, new RegExp(`half-life ${IDEA_HALF_LIFE_D} d`), "the decay rule is named on the board");
  assert.match(r.basis, /oldest 42 d/, "the oldest input's age is stated");
});

test("X42.33(p): a quote beyond the comparable PARCEL band drops, counted and named", async () => {
  const db = fakeDb({
    evidence: [
      quote({ rate: 60, disch_port: "Egypt", qty_mt: 60_000 }),
      quote({ rate: 95, disch_port: "Egypt", qty_mt: 5_000 }), // a 5k coaster does not price a 60k stem
    ],
    market_benchmarks: [],
  });
  const r = (await marketImpliedIdea(db, { ...BASE, order_qty_mt: 60_000 }))!;
  assert.equal(r.n_quotes, 1, "the coaster quote is out of band");
  assert.match(r.basis, /out-of-band/, "the drop is reported, never silent");
});

test("X42.33(p): unscaled inputs SAY they are unscaled — no figure poses as scaled", async () => {
  const db = fakeDb({
    evidence: [quote({ rate: 60, disch_port: "Egypt" })],
    market_benchmarks: [],
  });
  const r = (await marketImpliedIdea(db, { ...BASE, order_nm: 4200 }))!;
  assert.match(r.basis, /UNSCALED for voyage length/, "an area-level quote has no route to scale by, and says so");
});

test("X42.33(p): the VAULT outranks quotes, and $/day never answers a $/mt question", async () => {
  const vaultRow = (unit: string, lo: number, hi: number) => ({
    tenant_id: T, state: "active", source: "Armada", source_type: "index",
    unit, value_lo: lo, value_hi: hi,
    effective_from: "2026-08-01", effective_to: "2026-08-06",
    load_basin: "morocco", discharge_basin: "egypt", segment: "unspecified",
    parcel_band: "unspecified", cargo: "unspecified", war_risk_regime: "unspecified",
    decay_class: "index",
  });
  const withVault = fakeDb({
    evidence: [quote({ rate: 60, disch_port: "Egypt" })],
    market_benchmarks: [vaultRow("$/mt", 44, 48)],
  });
  const r = (await marketImpliedIdea(withVault, BASE))!;
  assert.equal(r.source, "vault", "a benchmark at matching coordinates outranks loose quotes");
  assert.equal(r.usd_mt, 46, "the stored range midpoints only at USE, never at ingestion");
  assert.match(r.basis, /VAULT/);

  const dayOnly = fakeDb({
    evidence: [quote({ rate: 60, disch_port: "Egypt" })],
    market_benchmarks: [vaultRow("$/day", 18_000, 19_000)],
  });
  const r2 = (await marketImpliedIdea(dayOnly, BASE))!;
  assert.equal(r2.source, "quotes", "a $/day period print cannot answer a $/mt question — it falls through");
  assert.equal(r2.usd_mt, 60);
});

test("X42.33(p): a text-grade sentiment row carries no number and never prices anything", async () => {
  const db = fakeDb({
    evidence: [],
    market_benchmarks: [{
      tenant_id: T, state: "active", source: "desk", source_type: "sentiment",
      unit: "$/mt", value_lo: null, value_hi: null,
      effective_from: "2026-08-01", effective_to: "2026-08-06",
      load_basin: "morocco", discharge_basin: "egypt", segment: "unspecified",
      parcel_band: "unspecified", cargo: "unspecified", war_risk_regime: "unspecified",
    }],
  });
  assert.equal(await marketImpliedIdea(db, BASE), null,
    "'very high 90ies' informs a human, never arithmetic (X41.2)");
});

test("X42.33(p): nothing anywhere near → NULL, so the caller can name the gap", async () => {
  const db = fakeDb({ evidence: [], market_benchmarks: [] });
  assert.equal(await marketImpliedIdea(db, BASE), null);
});
