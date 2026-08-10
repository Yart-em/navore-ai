/**
 * Partner-list import: the role map's honesty rules, the verdict wall, and
 * merge-by-domain — the policies that keep an external resolution from
 * clobbering what the pipeline already knows.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mapImportRole, importPartnerBatch } from "../lib/backfill/partner-import";

test("role map: X29 vocabulary, supply only where the classification supports it, unclassified stamps NOTHING", () => {
  assert.deepEqual(mapImportRole("shipowner"), { role: "shipowner", supply: true });
  assert.deepEqual(mapImportRole("commercial operator"), { role: "operator", supply: true });
  assert.deepEqual(mapImportRole("chartering broker"), { role: "owners_broker", supply: false });
  assert.deepEqual(mapImportRole("S&P broker"), { role: "snp_broker", supply: false });
  assert.deepEqual(mapImportRole("forwarder"), { role: "agent", supply: false });
  assert.deepEqual(mapImportRole("technical manager"), { role: null, supply: false }, "crewing/ISM — no commercial role invented");
  assert.deepEqual(mapImportRole("unclassified"), { role: null, supply: null }, "resolves nothing — stays in the queue");
  assert.deepEqual(mapImportRole(null), { role: null, supply: null });
});

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = tables[table] ?? (tables[table] = []);
      const filters: [string, string, unknown][] = [];
      let op = "select"; let payload: Row | null = null;
      const val = (r: Row, col: string) => r[col];
      const match = (r: Row) => filters.every(([m, c, v]) => {
        if (m === "eq") return String(val(r, c)) === String(v);
        if (m === "ilike") { const p = String(v).toLowerCase(); return p.endsWith("%") ? String(val(r, c) ?? "").toLowerCase().startsWith(p.slice(0, -1)) : String(val(r, c) ?? "").toLowerCase() === p; }
        return true; // or/cs filters: the fake serves all rows; dedup is by the caller's set
      });
      const b: Record<string, unknown> = {};
      const chain = () => b;
      b.select = () => chain(); b.limit = () => chain();
      b.eq = (c: string, v: unknown) => { filters.push(["eq", c, v]); return chain(); };
      b.ilike = (c: string, v: unknown) => { filters.push(["ilike", c, v]); return chain(); };
      b.or = () => chain();
      b.maybeSingle = () => Promise.resolve({ data: rows.find(match) ?? null, error: null });
      b.insert = (p: Row) => { op = "insert"; payload = p; return chain(); };
      b.update = (p: Row) => { op = "update"; payload = p; return chain(); };
      b.upsert = (p: Row) => { op = "upsert"; payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (op === "insert" || op === "upsert") { rows.push({ ...(payload as Row) }); return Promise.resolve({ data: null, error: null }).then(ok); }
        if (op === "update") { for (const r of rows.filter(match)) Object.assign(r, payload as Row); return Promise.resolve({ data: null, error: null }).then(ok); }
        return Promise.resolve({ data: rows.filter(match), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, tables };
}

const co = (over: Row = {}): never => ({
  id: "imp-1", name: "Alpha Shipping Ltd", domain: "alphaship.gr", domain_root: "alphaship.gr",
  role: "shipowner", operational_status: "active",
  classification: { evidence: [{ quote: "We own and operate a fleet of 12 bulkers", url: "https://alphaship.gr" }], confidence: "high", source_tier: "self_description" },
  ...over,
}) as never;

test("verdict wall: an existing verdict is never clobbered; a null-verdict company is filled and stamped with quotable evidence", async () => {
  const db = fakeDb({
    companies: [
      { id: "book-1", tenant_id: "t-1", name: "Alpha Shipping", domain_root: "alphaship.gr", role: "operator", can_supply_tonnage: true },
      { id: "book-2", tenant_id: "t-1", name: "Beta Chartering", domain_root: "betachart.com", role: null, can_supply_tonnage: null, domain: null, lane: null, operational_status: null, parent_group: null },
    ],
    relationship_notes: [], contacts: [], vessels: [], vessel_contacts: [],
  });
  const stats = await importPartnerBatch(db.client as never, "t-1", {
    companies: [co(), co({ id: "imp-2", name: "Beta Chartering Co", domain: "betachart.com", domain_root: "betachart.com", role: "chartering broker" })],
  });
  assert.equal(stats.companies_merged, 2, "both matched by domain — zero duplicates minted");
  assert.equal(stats.companies_skipped_existing_verdict, 1, "Alpha's verdict stands untouched");
  assert.equal(db.tables.companies[0].role, "operator", "…literally untouched");
  assert.equal(stats.companies_role_stamped, 1, "Beta gets the import's role");
  assert.equal(db.tables.companies[1].role, "owners_broker");
  assert.equal(db.tables.companies[1].can_supply_tonnage, false, "a broker supplies none until her circulars prove it (X29.1)");
  assert.equal(stats.notes_written, 1);
  const note = db.tables.relationship_notes[0].derivation as Record<string, unknown>;
  assert.ok(String(note.artifact_note).includes("partner-list import"), "provenance named");
});

test("a NEW company lands with the import id; unclassified new rows stamp no verdict", async () => {
  const db = fakeDb({ companies: [], relationship_notes: [], contacts: [], vessels: [], vessel_contacts: [] });
  const stats = await importPartnerBatch(db.client as never, "t-1", {
    companies: [co({ id: "imp-9", name: "Gamma Marine", domain: "gammamarine.com", domain_root: "gammamarine.com", role: "unclassified" })],
  });
  assert.equal(stats.companies_created, 1);
  assert.equal(stats.companies_role_stamped, 0, "unclassified resolves nothing — the queue keeps it");
  assert.equal(db.tables.companies[0].id, "imp-9", "deterministic import id kept");
  assert.equal(db.tables.companies[0].can_supply_tonnage, undefined);
});

test("contacts dedup by email and attach by domain; links land as registry-tier access routes", async () => {
  const db = fakeDb({
    companies: [{ id: "book-2", tenant_id: "t-1", name: "Beta", domain_root: "betachart.com" }],
    contacts: [{ tenant_id: "t-1", channel_ids: { email: [{ v: "old@betachart.com" }] } }],
    relationship_notes: [], vessels: [], vessel_contacts: [],
  });
  const stats = await importPartnerBatch(db.client as never, "t-1", {
    contacts: [
      { id: "c1", email: "old@betachart.com", company_domain: "betachart.com" } as never,
      { id: "c2", email: "new@betachart.com", company_domain: "betachart.com", name: "Nikos" } as never,
      { id: "c3", email: "lost@nowhere-book.com", company_domain: "nowhere-book.com" } as never,
    ],
    vessels: [{ imo: 9900001, name: "TEST HULL", dwt: 5000 } as never],
    links: [
      { imo: 9900001, vessel_name: "TEST HULL", company_domain: "betachart.com", relation: "operates", sign: 1 } as never,
      { imo: 9900002, company_domain: "unknown-dom.com" } as never,
    ],
  });
  assert.equal(stats.contacts_existing, 1, "old@ deduped");
  assert.equal(stats.contacts_created, 2);
  assert.equal(stats.contacts_no_company, 1, "no book company for the domain — contact still lands, companyless");
  assert.equal(stats.vessels_created, 1);
  assert.equal(stats.links_created, 1);
  assert.equal(stats.links_no_company, 1, "unknown domain — counted, never guessed");
  const link = db.tables.vessel_contacts[0];
  assert.equal(link.access_kind, "registry_only");
  assert.equal(link.evidence_source, "web_resolution", "in-vocabulary — the CHECK constraint class stays dead");
  assert.equal(link.company_id, "book-2");
});
