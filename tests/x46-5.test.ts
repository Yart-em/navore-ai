/**
 * X46.5 (+addendum) — company identity pins.
 *
 *  1. attachCompany against a book PAST 1,000 rows: the GMZ spelling
 *     ("GMZ Ship Management Co (Hellas) SA") returns the EXISTING row — by
 *     the domain rung, then by the normalized-name rung — with no insert.
 *     The old shape read a limit(1000) unordered window and matched in JS,
 *     so the twin beyond row 1,000 was invisible and a third row was minted.
 *  2. a domain can no longer be written as the company NAME: a domain-only
 *     creation writes name = null + domain.
 *  3. mergeCompanies repoints all ELEVEN references with zero orphans, folds
 *     the loser names into company_aliases (tenant_id NOT NULL there), fills
 *     survivor NULLs only, unions the role to the more specific reading, and
 *     writes the company_merges audit with the full repoint map.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSupabase } from "./fake-supabase";
import { attachCompany } from "../lib/discovery/book-first";
import { looksLikeDomain, normalizeCompanyName } from "../lib/companies/identity";
import { chooseSurvivor, mergeCompanies, MERGE_REPOINTS } from "../lib/companies/merge";
import { moreSpecificRole } from "../lib/companies/roles";

const T = "t-1";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 1,500 filler rows + the twin BEYOND row 1,000 — the window the old code read. */
function bigBook(twin: Record<string, unknown>): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < 1500; i++) {
    rows.push({
      id: `c-${String(i).padStart(4, "0")}`, tenant_id: T,
      name: `Filler Shipping ${i}`, name_normalized: normalizeCompanyName(`Filler Shipping ${i}`),
      company_imo: null, country: null, domain: null,
    });
  }
  rows.push(twin); // row 1,501 — invisible to a limit(1000) window
  return rows;
}

test("X46.5 acceptance: booking the GMZ spelling against a 1,500-row book returns the EXISTING id — domain rung", async () => {
  const db = fakeSupabase({
    companies: bigBook({
      id: "gmz-twin", tenant_id: T,
      name: "GMZ Ship Management (Hellas)", name_normalized: normalizeCompanyName("GMZ Ship Management (Hellas)"),
      company_imo: null, country: null, domain: "gmzhellas.com",
    }),
  });
  const r = await attachCompany(db.db, T, { name: "GMZ Ship Management Co (Hellas) SA", domain: "gmzhellas.com" });
  assert.equal(r.companyId, "gmz-twin", "the twin beyond row 1,000 must be found");
  assert.equal(r.created, false);
  assert.equal(r.matchedBy, "domain", "the X39.1 co:domain rung fires before the name rung");
  assert.equal(db.to("companies").filter((w) => w.op === "insert").length, 0, "no duplicate row minted");
});

test("X46.5 acceptance: the name rung finds the twin when no domain is carried", async () => {
  const db = fakeSupabase({
    companies: bigBook({
      id: "gmz-name", tenant_id: T,
      name: "GMZ Ship Management (Hellas)", name_normalized: normalizeCompanyName("GMZ Ship Management (Hellas)"),
      company_imo: null, country: null, domain: null,
    }),
  });
  const r = await attachCompany(db.db, T, { name: "GMZ Ship Management Co (Hellas) SA" });
  assert.equal(r.companyId, "gmz-name");
  assert.equal(r.created, false);
  assert.equal(r.matchedBy, "name", "normalized-name eq — Co/SA strip to the same key as the bare spelling");
});

test("X46.5: the imo rung still leads, and a fill never overwrites a set value", async () => {
  const db = fakeSupabase({
    companies: [{
      id: "co-imo", tenant_id: T, name: "GMZ Ship Management (Hellas)",
      name_normalized: normalizeCompanyName("GMZ Ship Management (Hellas)"),
      company_imo: 5800001, country: null, domain: "gmzhellas.com",
    }],
  });
  const r = await attachCompany(db.db, T, { name: "GMZ Ship Management Co (Hellas) SA", company_imo: 5800001, domain: "other.example", country: "GR" });
  assert.equal(r.matchedBy, "company_imo");
  const fill = db.to("companies").find((w) => w.op === "update");
  assert.ok(fill, "the country NULL fills");
  assert.deepEqual(fill!.row, { country: "GR" }, "fill-in only: the held domain is never overwritten by a later lane");
});

test("X46.5 defect 3: a domain passed AS the name writes name = null + domain, never name = domain", async () => {
  assert.equal(looksLikeDomain("gmzhellas.com"), true);
  assert.equal(looksLikeDomain("www.gmzhellas.com"), true);
  assert.equal(looksLikeDomain("GMZ Ship Management"), false);

  const db = fakeSupabase({ companies: [] });
  const r = await attachCompany(db.db, T, { name: "gmzhellas.com" });
  assert.equal(r.created, true);
  const ins = db.to("companies").find((w) => w.op === "insert");
  assert.ok(ins);
  const row = ins!.row as Record<string, unknown>;
  assert.equal(row.name, null, "a domain is not a company name");
  assert.equal(row.name_normalized, null);
  assert.equal(row.domain, "gmzhellas.com", "the domain is reclassified to its honest column");
});

test("X46.5: a second ingest of the same domain under a different spelling attaches to the existing row", async () => {
  const db = fakeSupabase({
    companies: [{
      id: "co-1", tenant_id: T, name: null, name_normalized: null,
      company_imo: null, country: null, domain: "gmzhellas.com",
    }],
  });
  // the domain-only row first…
  const again = await attachCompany(db.db, T, { name: "gmzhellas.com" });
  assert.equal(again.created, false);
  assert.equal(again.companyId, "co-1");
  // …then the resolved name arrives and FILLS the null name on the same row
  const named = await attachCompany(db.db, T, { name: "GMZ Ship Management Co (Hellas) SA", domain: "gmzhellas.com" });
  assert.equal(named.created, false);
  assert.equal(named.companyId, "co-1");
  const fill = db.to("companies").filter((w) => w.op === "update").pop();
  assert.deepEqual(fill!.row, { name: "GMZ Ship Management Co (Hellas) SA", name_normalized: "gmz ship management (hellas)" });
});

/* ─────────────────────── the merge instrument ─────────────────────── */

function gmzBook() {
  return {
    companies: [
      { id: "surv", tenant_id: T, name: "GMZ Ship Management Co (Hellas) SA", role: "owner_operator", company_imo: null, domain: null, country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
      { id: "lose-a", tenant_id: T, name: "GMZ Shipmanagement Hellas", role: "owner_operator", company_imo: null, domain: "gmzhellas.com", country: "GR", fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: { domain_source: "ladder_0b_lite" } },
      { id: "lose-b", tenant_id: T, name: "gmzhellas.com", role: "snp_broker", company_imo: null, domain: "gmzhellas.com", country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
      { id: "child", tenant_id: T, name: "GMZ Crewing Sub", role: null, company_imo: null, domain: null, country: null, fleet_size: null, parent_group: "lose-a", can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
    ],
    contacts: [
      { id: "ct-1", tenant_id: T, company_id: "lose-a" },
      { id: "ct-2", tenant_id: T, company_id: "lose-b" },
      { id: "ct-3", tenant_id: T, company_id: "lose-b" },
      { id: "ct-other", tenant_id: T, company_id: "other-co" },
    ],
    vessel_contacts: [
      { id: "vc-1", tenant_id: T, company_id: "surv", imo: 9128154 },
      { id: "vc-3", tenant_id: T, company_id: "surv", imo: 9128155 },
      { id: "vc-4", tenant_id: T, company_id: "surv", imo: 9128156 },
      { id: "vc-2", tenant_id: T, company_id: "lose-b", imo: 8404460 },
    ],
    commercial_control_links: [{ id: "ccl-1", tenant_id: T, company_id: "lose-a" }],
    company_aliases: [
      { id: "al-1", tenant_id: T, company_id: "lose-a", alias: "gmz ship management" },
      { id: "al-2", tenant_id: T, company_id: "surv", alias: "gmz ship management" }, // the survivor ALREADY carries it
      { id: "al-3", tenant_id: T, company_id: "lose-b", alias: "gmz hellas" },
    ],
    company_lanes: [{ id: "cl-1", tenant_id: T, company_id: "lose-a" }],
    enrichment_rejects: [{ id: "er-1", tenant_id: T, company_id: "lose-b" }],
    negotiations: [{ id: "ng-1", tenant_id: T, counterparty_id: "lose-a" }],
    negotiation_rounds: [{ id: "nr-1", tenant_id: T, counterparty_id: "lose-b" }],
    outreach_log: [{ id: "ol-1", tenant_id: T, counterparty_id: "lose-b" }],
    relationship_notes: [{ id: "rn-1", tenant_id: T, counterparty_id: "lose-a" }],
  };
}

test("X46.5 addendum: a merge repoints all 11 references with zero orphans, and the audit carries the map", async () => {
  const tables = gmzBook();
  const db = fakeSupabase(tables);
  const r = await mergeCompanies(db.db, T, "surv", ["lose-a", "lose-b"], { decidedBy: "backfill" });

  assert.equal(r.survivorId, "surv");
  assert.deepEqual(r.loserIds.sort(), ["lose-a", "lose-b"]);

  // every reference table was repointed to the survivor — by id list, never a blanket update
  for (const { table, column } of MERGE_REPOINTS) {
    const upd = db.to(table).filter((w) => w.op === "update" && (w.row as Record<string, unknown>)[column] === "surv");
    assert.ok(upd.length > 0 || table === "companies" || table === "company_aliases", `${table}: expected a repoint update`);
  }
  const audit = db.to("company_merges").find((w) => w.op === "insert");
  assert.ok(audit, "the merge ledger row lands BEFORE the loser delete");
  const map = (audit!.row as Record<string, unknown>).repoint_map as Record<string, { count: number; ids: string[] }>;
  for (const { table } of MERGE_REPOINTS) assert.ok(table in map, `repoint_map covers ${table}`);
  assert.deepEqual(map.contacts.ids.sort(), ["ct-1", "ct-2", "ct-3"]);
  assert.deepEqual(map.vessel_contacts.ids, ["vc-2"]);
  assert.deepEqual(map.companies.ids, ["child"], "companies.parent_group is the 11th reference");
  assert.deepEqual(map.negotiations.ids, ["ng-1"]);
  assert.deepEqual(map.negotiation_rounds.ids, ["nr-1"]);
  assert.deepEqual(map.outreach_log.ids, ["ol-1"]);
  assert.deepEqual(map.relationship_notes.ids, ["rn-1"]);
  assert.deepEqual(map.commercial_control_links.ids, ["ccl-1"]);
  assert.deepEqual(map.company_lanes.ids, ["cl-1"]);
  assert.deepEqual(map.enrichment_rejects.ids, ["er-1"]);
  // the alias the survivor already held deletes as the exact duplicate it is; the other repoints
  assert.deepEqual(map.company_aliases.ids, ["al-3"]);
  assert.deepEqual(map.company_aliases_duplicates_dropped.ids, ["al-1"]);

  // zero orphans: every loser-referencing row id in the book appears in the repoint map
  const loserRefs: string[] = [];
  for (const { table, column } of MERGE_REPOINTS) {
    for (const row of (tables as Record<string, Record<string, unknown>[]>)[table] ?? []) {
      if (row[column] === "lose-a" || row[column] === "lose-b") loserRefs.push(`${table}:${row.id}`);
    }
  }
  const moved = new Set(Object.entries(map).flatMap(([t, v]) => v.ids.map((id) => `${t === "company_aliases_duplicates_dropped" ? "company_aliases" : t}:${id}`)));
  for (const ref of loserRefs) assert.ok(moved.has(ref), `orphan left behind: ${ref}`);

  // survivor fills: NULLs only — domain/country from losers, role stays the survivor's specific one
  const survivorUpd = db.to("companies").find((w) => w.op === "update" && (w.row as Record<string, unknown>).domain === "gmzhellas.com");
  assert.ok(survivorUpd);
  const srow = survivorUpd!.row as Record<string, unknown>;
  assert.equal(srow.domain, "gmzhellas.com");
  assert.equal(srow.country, "GR");
  assert.equal(srow.role, undefined, "survivor already carries the most specific reading — nothing to change");
  const cls = srow.classification as { merged_from: { id: string }[]; merged_roles: { role: string }[] };
  assert.equal(cls.merged_from.length, 2, "the losers' evidence is preserved, never dropped");
  assert.ok(cls.merged_roles.some((x) => x.role === "snp_broker"), "the losing snp_broker reading is kept, named");

  // loser names fold into company_aliases with tenant_id; the domain-as-name does not become an alias
  const aliasIns = db.to("company_aliases").find((w) => w.op === "upsert");
  assert.ok(aliasIns);
  const aliasRows = aliasIns!.row as { tenant_id: string; company_id: string; alias: string }[];
  assert.deepEqual(aliasRows.map((a) => a.alias), ["gmz shipmanagement hellas"]);
  assert.ok(aliasRows.every((a) => a.tenant_id === T && a.company_id === "surv"));

  // the losers are deleted LAST, tenant-scoped
  const del = db.to("companies").find((w) => w.op === "delete");
  assert.ok(del, "the loser rows are deleted after the audit lands");
});

test("X46.5: a loser name that IS the survivor's normalized name folds to nothing — no redundant alias", async () => {
  const db = fakeSupabase({
    companies: [
      { id: "surv", tenant_id: T, name: "GMZ Ship Management Co (Hellas) SA", role: "owner_operator", company_imo: null, domain: null, country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
      { id: "lose", tenant_id: T, name: "GMZ Ship Management (Hellas)", role: null, company_imo: null, domain: null, country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
    ],
  });
  const r = await mergeCompanies(db.db, T, "surv", ["lose"]);
  assert.deepEqual(r.aliasesAdded, [], "the normalized name rung already covers the identical spelling");
  assert.equal(db.to("company_aliases").filter((w) => w.op === "upsert").length, 0);
});

test("X46.5: the role union promotes the more specific reading onto a broker-labelled survivor", async () => {
  // the defect's own shape: the domain-named row was snp_broker while its twins were owner_operator
  assert.equal(moreSpecificRole("snp_broker", "owner_operator"), "owner_operator");
  assert.equal(moreSpecificRole("owner_operator", "snp_broker"), "owner_operator");
  assert.equal(moreSpecificRole(null, "cargo_broker"), "cargo_broker");

  const tables = gmzBook();
  // flip it: the SURVIVOR carries the broker reading, a loser carries the tonnage one
  (tables.companies[0] as Record<string, unknown>).role = "snp_broker";
  const db = fakeSupabase(tables);
  const r = await mergeCompanies(db.db, T, "surv", ["lose-a", "lose-b"]);
  assert.equal(r.filled.role, "owner_operator", "tonnage control outranks the desk-mix reading");
  assert.equal(r.filled.domain, "gmzhellas.com");
});

test("X46.5: chooseSurvivor — vessel links first, then company_imo, then most contacts", async () => {
  const tables = gmzBook();
  const db = fakeSupabase(tables);
  const choice = await chooseSurvivor(db.db, T, ["surv", "lose-a", "lose-b"]);
  assert.equal(choice.survivorId, "surv", "the row with the vessel links is the one the hull lookups reach");
  assert.match(choice.rationale, /vessel link/);

  const db2 = fakeSupabase({
    companies: [
      { id: "a", tenant_id: T, name: "A", company_imo: 5800001 },
      { id: "b", tenant_id: T, name: "B", company_imo: null },
    ],
    vessel_contacts: [],
    contacts: [{ id: "c1", tenant_id: T, company_id: "b" }, { id: "c2", tenant_id: T, company_id: "b" }],
  });
  const byImo = await chooseSurvivor(db2.db, T, ["a", "b"]);
  assert.equal(byImo.survivorId, "a", "hard identity outranks the contact count");

  const db3 = fakeSupabase({
    companies: [
      { id: "a", tenant_id: T, name: "A", company_imo: null },
      { id: "b", tenant_id: T, name: "B", company_imo: null },
    ],
    vessel_contacts: [],
    contacts: [{ id: "c1", tenant_id: T, company_id: "b" }, { id: "c2", tenant_id: T, company_id: "b" }],
  });
  const byContacts = await chooseSurvivor(db3.db, T, ["a", "b"]);
  assert.equal(byContacts.survivorId, "b", "most contacts, last");
});

test("X46.5: relationship_notes seat collisions fold, never violate relationship_notes_cp_seat_uidx (the COSCO merge failure)", async () => {
  // live 2026-08-13: merging the four COSCO Bulk rows threw on the repoint —
  // two rows held notes for the same seat. The survivor wins its seat; of
  // loser-vs-loser collisions exactly one note survives (latest recomputed).
  const db = fakeSupabase({
    companies: [
      { id: "surv", tenant_id: T, name: "COSCO SHIPPING Bulk Co., Ltd.", role: "shipowner", company_imo: null, domain: "chinabulker.com", country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
      { id: "lose-a", tenant_id: T, name: "COSCO Shipping Bulk", role: null, company_imo: null, domain: "coscoshippingbulk.com", country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
      { id: "lose-b", tenant_id: T, name: "chinacoscobulk.com", role: "shipowner", company_imo: null, domain: "chinacoscobulk.com", country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
    ],
    relationship_notes: [
      { id: "rn-s", tenant_id: T, counterparty_id: "surv", acting_for: "charterer", recomputed_at: "2026-08-10" },
      { id: "rn-a1", tenant_id: T, counterparty_id: "lose-a", acting_for: "charterer", recomputed_at: "2026-08-11" }, // survivor holds the seat → drops
      { id: "rn-a2", tenant_id: T, counterparty_id: "lose-a", acting_for: "owner", recomputed_at: "2026-08-01" },      // collides with rn-b3, older → drops
      { id: "rn-b1", tenant_id: T, counterparty_id: "lose-b", acting_for: "charterer", recomputed_at: "2026-08-12" }, // survivor holds the seat → drops
      { id: "rn-b2", tenant_id: T, counterparty_id: "lose-b", acting_for: null, recomputed_at: null },                 // null seat never collides → repoints
      { id: "rn-b3", tenant_id: T, counterparty_id: "lose-b", acting_for: "owner", recomputed_at: "2026-08-03" },      // the surviving loser-loser note → repoints
    ],
  });
  const r = await mergeCompanies(db.db, T, "surv", ["lose-a", "lose-b"], { decidedBy: "x48-cosco" });
  const audit = db.to("company_merges").find((w) => w.op === "insert");
  const map = (audit!.row as Record<string, unknown>).repoint_map as Record<string, { count: number; ids: string[] }>;
  assert.deepEqual(map.relationship_notes.ids.sort(), ["rn-b2", "rn-b3"], "only the non-colliding notes repoint");
  assert.deepEqual(map.relationship_notes_duplicates_dropped.ids.sort(), ["rn-a1", "rn-a2", "rn-b1"], "every seat collision is dropped and NAMED");
  assert.deepEqual(r.repointed.relationship_notes, 2);
});

/* ─────────────────────── the migration's own pins ─────────────────────── */
test("X46.5 migration: the normalized-name rung, the honest null name, and the merge ledger", () => {
  const dir = join(ROOT, "supabase/migrations");
  const f = readdirSync(dir).find((x) => x.startsWith("0110"));
  assert.ok(f, "the 0110 migration exists");
  const sql = readFileSync(join(dir, f!), "utf8");
  const code = sql.replace(/\/\*[\s\S]*?\*\//g, " ").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

  assert.match(code, /alter table companies add column if not exists name_normalized text/, "the co:name rung key");
  assert.match(code, /create index if not exists companies_name_normalized_idx/, "the rung is indexed, not scanned");
  assert.match(code, /create trigger companies_name_normalized_trg/, "every write path maintains the key, not just attachCompany");
  assert.match(code, /alter table companies alter column name drop not null/, "name = null is the honest shape of a domain-only row");
  assert.match(code, /create table if not exists company_merges/, "the merge ledger");
  assert.match(code, /revoke insert, update, delete on company_merges from anon, authenticated/, "service-role writes only (the rls ratchet)");
  assert.match(code, /repoint_map\s+jsonb not null/, "the reversal instrument is NOT NULL — a merge without its map cannot be written");
});
