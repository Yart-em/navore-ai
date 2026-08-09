/**
 * X45 — fleet enumeration: identity either/or/or, the Changchang rejection,
 * landing writes, and the directory pull's cursor discipline.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCompanySpelling, syncCompanyFleet } from "../lib/discovery/fleet-sync";
import { fetchDirectoryPage, runDirectorySlice, directoryRowFromVendor } from "../lib/discovery/fleet-directory";

type Row = Record<string, unknown>;

function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = tables[table] ?? [];
      const filters: [string, string, unknown][] = [];
      let op = "select";
      let payload: Row | Row[] | null = null;
      const match = (r: Row) => filters.every(([m, col, v]) => {
        if (m === "eq") return String(r[col]) === String(v);
        if (m === "ilike") {
          // real ilike semantics: % is a wildcard anywhere (the loop-2 bug
          // hid behind a startsWith fake — never again)
          const rx = new RegExp("^" + String(v).toLowerCase().split("%").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
          return rx.test(String(r[col] ?? "").toLowerCase());
        }
        if (m === "in") return Array.isArray(v) && v.map(String).includes(String(r[col]));
        return true;
      });
      const b: Record<string, unknown> = {};
      const chain = () => b;
      b.select = () => chain();
      b.limit = () => chain();
      b.eq = (c: string, v: unknown) => { filters.push(["eq", c, v]); return chain(); };
      b.ilike = (c: string, v: unknown) => { filters.push(["ilike", c, v]); return chain(); };
      b.in = (c: string, v: unknown) => { filters.push(["in", c, v]); return chain(); };
      b.maybeSingle = () => Promise.resolve({ data: rows.find(match) ?? null, error: null });
      b.update = (p: Row) => { op = "update"; payload = p; return chain(); };
      b.upsert = (p: Row | Row[]) => { op = "upsert"; payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (op === "update") {
          for (const r of rows.filter(match)) Object.assign(r, payload as Row);
          return Promise.resolve({ data: null, error: null }).then(ok);
        }
        if (op === "upsert") {
          for (const p of Array.isArray(payload) ? payload as Row[] : [payload as Row]) {
            const keyCol = table === "reference_syncs" ? "key" : "imo";
            const ix = rows.findIndex((r) => String(r[keyCol]) === String(p[keyCol]));
            if (ix >= 0) rows[ix] = { ...rows[ix], ...p };
            else rows.push({ ...p });
          }
          return Promise.resolve({ data: null, error: null }).then(ok);
        }
        return Promise.resolve({ data: rows.filter(match), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, tables };
}

test("X45.1: spelling normalization strips corporate suffixes, never sector words", () => {
  assert.equal(normalizeCompanySpelling("Arklow Shipping Limited"), "arklow shipping");
  assert.equal(normalizeCompanySpelling("Arklow Shipping"), "arklow shipping");
  assert.equal(normalizeCompanySpelling("COSCO (HK) SHIPPING COMPANY LIMITED"), "cosco hk shipping");
  assert.notEqual(normalizeCompanySpelling("Oldendorff Carriers"), normalizeCompanySpelling("Oldendorff"));
});

const FRESH = { key: "ownership_directory", cursor: 0, rows_total: 3, completed_at: new Date().toISOString() };

const dirRow = (imo: number, cm: string | null, cmImo: number | null = null): Row => ({
  imo, registered_name: `V${imo}`, beneficial_owner: null, beneficial_owner_imo: null,
  operator: null, operator_imo: null, commercial_manager: cm, commercial_manager_imo: cmImo,
  flag: "IE", built_year: 2015, dwt: 5000,
});

test("X45: name-keyed match lands the fleet; a same-spelling different-IMO row is REJECTED", async () => {
  const db = fakeDb({
    reference_syncs: [{ ...FRESH }],
    companies: [{ id: "co-1", tenant_id: "t-1", name: "Arklow Shipping Limited", company_imo: 111, fleet_size: null }],
    company_aliases: [],
    ownership_directory: [
      dirRow(9001, "Arklow Shipping"),            // name-keyed (no party imo)
      dirRow(9002, "Arklow Shipping Ltd", 111),   // imo path would also take it — but company_imo query is eq-based; this row matches name too
      dirRow(9003, "Arklow Shipping", 222),       // SAME spelling, DIFFERENT company imo → rejected
      dirRow(9004, "Arklow Marine Services"),     // different spelling (prefix hit) → not matched
    ],
    vessels: [],
    vessel_ownership: [],
  });
  const stats = await syncCompanyFleet(db.client as never, "t-1", "co-1");
  assert.equal(stats.rejected_imo_conflict, 1, "the Changchang rule fires structurally (9003: same spelling, imo 222≠111)");
  assert.equal(stats.matched_imo, 1, "9002 rides the hard key");
  assert.equal(stats.matched_name, 1, "9001 rides the name tier (no party imo → acceptable, flagged by tier)");
  assert.equal(stats.fleet_size, 2, "9004's prefix hit is NOT a spelling match — 'arklow marine' ≠ 'arklow shipping'");
});

test("X45: imo-keyed match + landing writes stubs, ownership rows, and the company stamp with both clocks", async () => {
  const db = fakeDb({
    reference_syncs: [{ ...FRESH }],
    companies: [{ id: "co-1", tenant_id: "t-1", name: "Berge Bulk", company_imo: 555, fleet_size: null }],
    company_aliases: [],
    ownership_directory: [dirRow(9101, "Berge Bulk", 555), dirRow(9102, "Berge Bulk", 555)],
    vessels: [{ imo: 9101, name: "KNOWN" }], // one hull already on the registry
    vessel_ownership: [],
  });
  const stats = await syncCompanyFleet(db.client as never, "t-1", "co-1");
  assert.equal(stats.identity_tier, "company_imo");
  assert.equal(stats.matched_imo, 2);
  assert.equal(stats.stubs_created, 1, "the known hull is never re-stubbed");
  assert.equal(stats.ownership_written, 2);
  assert.equal(stats.fleet_size, 2);
  const co = db.tables.companies[0];
  assert.equal(co.fleet_size, 2);
  assert.ok(co.fleet_synced_at, "the sync clock is stamped");
  assert.ok(String(co.fleet_sync_note).includes("tier=company_imo"), "the verdict is quotable");
});

test("X45.2: stale directory → a NOTE, never a vendor call or an error", async () => {
  const db = fakeDb({ reference_syncs: [], companies: [{ id: "co-1", tenant_id: "t-1", name: "X" }] });
  const stats = await syncCompanyFleet(db.client as never, "t-1", "co-1");
  assert.equal(stats.identity_tier, "none");
  assert.match(stats.note, /directory not pulled or stale/);
  assert.equal(stats.errors.length, 0);
});

test("X45.2 directory pull: cursor advances via meta.next, ends on empty page, survives a non-advancing cursor", async () => {
  const pages: Record<string, { data: Row[]; meta: { next?: number } }> = {
    "0": { data: [{ imo: "9001", vessel_name: "A", commercial_manager: "X Co" }], meta: { next: 1000 } },
    "1000": { data: [{ imo: "9002" }, { no_imo_here: true }], meta: { next: 1000 } }, // vendor echoes the cursor → must END, not loop
  };
  const fetcher = (async (url: string) => {
    const next = /next=(\d+)/.exec(url)![1];
    return { ok: true, status: 200, json: async () => pages[next], text: async () => "" };
  }) as never;
  process.env.DATALASTIC_API_KEY = "test-key";
  const p0 = await fetchDirectoryPage(0, fetcher);
  assert.equal(p0.rows.length, 1);
  assert.equal(p0.next, 1000);
  const p1 = await fetchDirectoryPage(1000, fetcher);
  assert.equal(p1.rows.length, 1, "the imo-less row is skipped");
  assert.equal(p1.skipped_no_imo, 1);
  assert.equal(p1.next, null, "a non-advancing vendor cursor ends the pull — no silent infinity");

  const db = fakeDb({ reference_syncs: [], ownership_directory: [] });
  const stats = await runDirectorySlice(db.client as never, { pages: 10, fetcher });
  assert.equal(stats.done, true);
  assert.equal(stats.rows_written, 2);
  assert.equal(db.tables.ownership_directory.length, 2);
  assert.ok(db.tables.reference_syncs[0].completed_at, "completion is stamped — freshness has a clock");
});

test("X45.2: the vendor mapper survives the measured shapes", () => {
  assert.equal(directoryRowFromVendor({ imo: "9344538", vessel_name: "ARKLOW VALE", built_year: "2015" })?.built_year, 2015);
  assert.equal(directoryRowFromVendor({ no: "imo" }), null);
});

test("QA loop-2 regression: punctuated directory spellings match — parens never hide a fleet", async () => {
  const db = fakeDb({
    reference_syncs: [{ ...FRESH }],
    companies: [{ id: "co-1", tenant_id: "t-1", name: "PACIFIC BASIN SHIPPING (HK) LIMITED", company_imo: null, fleet_size: null }],
    company_aliases: [],
    ownership_directory: [
      dirRow(9201, "Pacific Basin Shipping (HK)"),
      dirRow(9202, "Pacific Basin Shipping (HK)"),
      dirRow(9203, "Pacific Basin Chartering"), // different spelling — tokenized prefilter may return it, normalization must refuse it
    ],
    vessels: [], vessel_ownership: [],
  });
  const stats = await syncCompanyFleet(db.client as never, "t-1", "co-1");
  assert.equal(stats.identity_tier, "name_keyed");
  assert.equal(stats.fleet_size, 2, "both (HK) hulls match despite parens + caps + Limited; Chartering is refused");
});
