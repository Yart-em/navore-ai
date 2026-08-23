/**
 * X52.6 — `companies.domain` duplicate groups grew 16 → 23 between X46.5 and
 * the 2026-08-23 audit: the unique constraint stays blocked while duplicates
 * accumulate, and every new one makes the eventual sweep bigger.
 *
 * The fix is TWO halves, pinned here:
 *   1. migration 0122 — the ratchet. Guarded DO blocks create the unique
 *      indexes ONLY when zero duplicate groups remain, else raise a WARNING
 *      naming the count — never an abort (the pending-file doctrine);
 *   2. tools/merge-domain-backlog.ts — the backlog runner: dry-run default,
 *      per exact-domain group it plans through chooseSurvivor and applies
 *      through mergeCompanies on --write.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeSupabase } from "./fake-supabase";
import { mergeCompanies, MERGE_REPOINTS } from "../lib/companies/merge";
import { groupDuplicateDomains, planDomainGroup, type BacklogCompany } from "../tools/merge-domain-backlog";

const mig = readFileSync(new URL("../supabase/migrations/0122_domain_root_unique.sql", import.meta.url), "utf8");
const toolSrc = readFileSync(new URL("../tools/merge-domain-backlog.ts", import.meta.url), "utf8");

/* ── the migration: the guarded ratchet ────────────────────────────────── */

test("X52.6: 0122 creates the domain_root unique index ONLY at zero duplicate groups — else a WARNING naming the count, never an abort", () => {
  assert.ok(mig.includes("X52.6"), "provenance");
  // the guard shape: count the duplicate groups, create at zero, warn otherwise
  assert.match(mig, /select count\(\*\) into dup_groups from \([\s\S]*?group by tenant_id, domain_root\s+having count\(\*\) > 1/,
    "the domain_root guard counts duplicate (tenant_id, domain_root) groups");
  assert.match(mig, /if dup_groups = 0 then\s+create unique index if not exists companies_domain_root_uidx/,
    "the ratchet lands only when the backlog is zero");
  assert.match(mig, /raise warning 'X52\.6: companies_domain_root_uidx NOT created — % duplicate/, "the warning NAMES the count");
  assert.ok(!/raise exception/i.test(mig), "never aborts the paste — the pending-file doctrine");
  assert.match(mig, /on companies \(tenant_id, domain_root\) where domain_root is not null/,
    "per-tenant and partial: NULL roots (the freemail lane) never collide");
});

test("X52.6: the domain index is guarded identically — dupes exist today, and the header says the wait is intended", () => {
  assert.match(mig, /group by tenant_id, domain\s+having count\(\*\) > 1/);
  assert.match(mig, /create unique index if not exists companies_domain_uidx\s+on companies \(tenant_id, domain\) where domain is not null/);
  assert.match(mig, /raise warning 'X52\.6: companies_domain_uidx NOT created — % duplicate/, "the warning names the count here too");
  assert.match(mig, /23 at the 2026-08-23 audit/, "the header records today's count so the WARNING is not read as a failure");
  assert.match(mig, /the constraint is the ratchet/i, "the rule is named in the header");
  // both branches are idempotent: a re-apply after the backlog clears is the landing
  assert.match(mig, /if not exists companies_domain_root_uidx/);
  assert.match(mig, /if not exists companies_domain_uidx/);
});

test("X52.6: 0122 no-ops with a NOTICE where 0079's domain_root column is absent (migrations-only builds)", () => {
  assert.match(mig, /information_schema\.columns[\s\S]*?column_name = 'domain_root'/, "the column-existence guard");
  assert.match(mig, /raise notice 'X52\.6: companies\.domain_root is absent/, "skipped, not failed");
});

test("X52.6: the apply-chunks copy is byte-identical", () => {
  const chunk = readFileSync(new URL("../supabase/apply-chunks/0122_domain_root_unique.sql", import.meta.url), "utf8");
  assert.equal(chunk, mig);
});

/* ── the runner: grouping, planning, idempotency (fake db) ─────────────── */

const T = "tenant-1";
const book: BacklogCompany[] = [
  { id: "surv", tenant_id: T, name: "GMZ Ship Management Co (Hellas) SA", domain: null, company_imo: null },
  { id: "lose-a", tenant_id: T, name: "gmzhellas.com", domain: "gmzhellas.com", company_imo: null },
  { id: "lose-b", tenant_id: T, name: "GMZ Ship Management (Hellas)", domain: "gmzhellas.com", company_imo: null },
  { id: "solo", tenant_id: T, name: "Singleton Shipping", domain: "singleton.com", company_imo: 5550001 },
  { id: "blank", tenant_id: T, name: "Blank Domain Co", domain: "", company_imo: null },
  { id: "other-tenant-a", tenant_id: "tenant-2", name: "GMZ mirror A", domain: "gmzhellas.com", company_imo: null },
];

test("X52.6: grouping is by EXACT domain within one tenant — null/'' group nothing, singletons drop, tenants never mix", () => {
  const groups = groupDuplicateDomains(book);
  assert.equal(groups.size, 1, "gmzhellas.com on tenant-1 only — tenant-2 holds ONE row, which is not a duplicate");
  const g = groups.get(`${T} gmzhellas.com`)!;
  assert.deepEqual(g.map((c) => c.id).sort(), ["lose-a", "lose-b"]);
  // a second tenant holding the same domain twice is its own group, keyed apart
  const twoTenant = [...book, { id: "other-tenant-b", tenant_id: "tenant-2", name: "GMZ mirror B", domain: "gmzhellas.com", company_imo: null }];
  const g2 = groupDuplicateDomains(twoTenant);
  assert.equal(g2.size, 2);
  assert.ok(g2.has(`tenant-2 gmzhellas.com`), "same domain on another tenant is a SEPARATE group — a merge never crosses tenants");
});

test("X52.6: planDomainGroup drives chooseSurvivor (vessel links first) and carries per-member contact counts", async () => {
  const db = fakeSupabase({
    companies: [
      { id: "surv", tenant_id: T, name: "GMZ Ship Management Co (Hellas) SA", domain: null, company_imo: null },
      { id: "lose-a", tenant_id: T, name: "gmzhellas.com", domain: "gmzhellas.com", company_imo: null },
      { id: "lose-b", tenant_id: T, name: "GMZ Ship Management (Hellas)", domain: "gmzhellas.com", company_imo: null },
    ],
    contacts: [
      { id: "ct-1", tenant_id: T, company_id: "lose-a" },
      { id: "ct-2", tenant_id: T, company_id: "lose-a" },
      { id: "ct-3", tenant_id: T, company_id: "lose-b" },
    ],
    vessel_contacts: [
      { id: "vc-1", tenant_id: T, company_id: "surv", imo: 9128154 },
      { id: "vc-2", tenant_id: T, company_id: "surv", imo: 9128155 },
    ],
  });
  const group = groupDuplicateDomains([
    { id: "surv", tenant_id: T, name: null, domain: "gmzhellas.com", company_imo: null },
    { id: "lose-a", tenant_id: T, name: null, domain: "gmzhellas.com", company_imo: null },
    { id: "lose-b", tenant_id: T, name: null, domain: "gmzhellas.com", company_imo: null },
  ]).get(`${T} gmzhellas.com`)!;
  const plan = await planDomainGroup(db.db, T, "gmzhellas.com", group);
  assert.equal(plan.survivorId, "surv", "the row the hull lookups already reach");
  assert.deepEqual(plan.loserIds.sort(), ["lose-a", "lose-b"]);
  assert.equal(plan.contacts["lose-a"], 2);
  assert.equal(plan.contacts["lose-b"], 1);
  assert.equal(plan.contacts["surv"], 0, "0-filled — the plan prints every member's weight");
  assert.match(plan.rationale, /vessel link/);
});

test("X52.6: --write through mergeCompanies converges — the post-merge book regroups to ZERO (idempotent by construction)", async () => {
  const tables = {
    companies: [
      { id: "surv", tenant_id: T, name: "GMZ Ship Management Co (Hellas) SA", domain: null, company_imo: null },
      { id: "lose-a", tenant_id: T, name: "gmzhellas.com", domain: "gmzhellas.com", company_imo: null },
      { id: "lose-b", tenant_id: T, name: "GMZ Ship Management (Hellas)", domain: "gmzhellas.com", company_imo: null },
    ],
    contacts: [{ id: "ct-1", tenant_id: T, company_id: "lose-a" }],
    vessel_contacts: [{ id: "vc-1", tenant_id: T, company_id: "surv", imo: 9128154 }],
  };
  const db = fakeSupabase(tables);
  // the real GMZ shape (X46.5): the vessel-linked row holds domain NULL, so
  // the exact-domain group is the two domain-holders — the plan must pick
  // between them (contact count), and the null-domain twin is the name-rung's
  // business, not this runner's.
  const group = groupDuplicateDomains(tables.companies).get(`${T} gmzhellas.com`)!;
  assert.deepEqual(group.map((c) => c.id).sort(), ["lose-a", "lose-b"]);
  const plan = await planDomainGroup(db.db, T, "gmzhellas.com", group);
  assert.equal(plan.survivorId, "lose-a", "no vessel links inside the group — most contacts wins");

  const r = await mergeCompanies(db.db, T, plan.survivorId, plan.loserIds, {
    decidedBy: "backfill",
    rationale: `X52.6 domain-merge backlog (gmzhellas.com): ${plan.rationale}`,
  });
  assert.deepEqual(r.loserIds, ["lose-b"]);
  // the losers are deleted last, tenant-scoped — and the AUDIT row landed first
  const del = db.to("companies").find((w) => w.op === "delete");
  assert.ok(del, "the loser delete happened");
  assert.ok(
    db.to("company_merges").some((w) => w.op === "insert"),
    "every merge lands in company_merges — auditable and reversible",
  );
  for (const { table } of MERGE_REPOINTS) {
    assert.ok(table in r.repointed, `repoint map covers ${table}`);
  }
  // the convergence property: losers gone, the remaining book has NO duplicate group
  const remaining = tables.companies.filter((c) => !r.loserIds.includes(c.id));
  assert.equal(groupDuplicateDomains(remaining).size, 0, "a re-run after the merge finds no work");
});

test("X52.6: the runner is dry-run by default and scopes per exact-domain group", () => {
  assert.match(toolSrc, /const write = args\.includes\("--write"\)/);
  assert.match(toolSrc, /if \(!write\) continue;/, "no plan is applied without --write");
  assert.match(toolSrc, /groupDuplicateDomains/, "drives by exact domain groups");
  assert.match(toolSrc, /require\.main === module/, "importable without executing — the tests above depend on it");
  assert.match(toolSrc, /decidedBy: "backfill"/);
  assert.match(toolSrc, /X52\.6 domain-merge backlog/, "the audit rationale carries the provenance");
});
