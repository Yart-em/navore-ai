/**
 * X48 — the GROUP half: the counterparty group plane. COSCO on the live book
 * is 16 company rows / ~77 contacts in FOUR species; species 4 (contact
 * dedup) landed in fc35977 (x48-a). The pins here:
 *
 *  1. set_group — the head+members wiring of companies.parent_group (ZERO
 *     times populated book-wide): idempotent, tenant-scoped, nested groups
 *     REFUSED by name, and a group query returns the family;
 *  2. merge_entities — drives the X46.5 mergeCompanies instrument (never
 *     rewrites it): web/legacy domains fold into company_aliases (the gap
 *     the instrument does not cover), dead-domain emails keep a
 *     status:"legacy" marker so outreach never mails a dead lane while
 *     identity matching still recognizes them;
 *  3. re_attribute — the coscoshippingspe.nl case: signature
 *     company_as_signed outranks the resolver's guess; old name folds to
 *     aliases with provenance, the evidence string is recorded;
 *  4. the group-aware contact pick — group-wide rank named+mobile+email >
 *     named+email > named+WA-only > role mailbox, a named human anywhere in
 *     the group outranks a role mailbox on the "right" subsidiary, the
 *     X42.33(e) sendable wall holds, and a group-wide role-only outcome
 *     still fires the X48.2 aim;
 *  5. the outreach ledger — one approach per GROUP per order: two
 *     subsidiaries of one group on one stem is a NAMED refusal; different
 *     groups on one stem is allowed;
 *  6. the risk gate — the X40.5c willingness doctrine lifted from fleets to
 *     groups: a proven member seeds the group; role/can_supply_tonnage NEVER
 *     inherit (pinned in both directions);
 *  7. the triggers — the resolver's entity-grade group evidence sets
 *     parent_group through the X46.5 attachCompany rungs; token-similar
 *     names (atlas-/blue- clusters) stay UNGROUPED (the negative control);
 *  8. fix_domain_roots — URL-shaped roots recomputed with the registrable
 *     root; the uncommitted-0079 column absent → a NAMED no-op;
 *  9. the worker is a one-off secret-gated ops instrument — dry-run by
 *     default, NO cron, NOT in the WORKERS registry (the email-repair /
 *     contact-dedup precedent).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  registrableRoot,
  setGroup,
  mergeEntities,
  reAttribute,
  fixDomainRoots,
  groupFamilyOf,
  groupContactRank,
  pickGroupContact,
  applyGroupEvidence,
  groupKeysForImos,
} from "../lib/companies/groups";
import { laneForCandidate, fireSignatureMineAims } from "../lib/engine/matching/lanes";
import { evaluateGuardrails } from "../lib/outreach/guardrails";
import { runRiskGate } from "../lib/engine/matching/risk-gates";
import { RISK_AREAS } from "../lib/engine/matching/x40-config";
import { channelEntryKey, normalizeChannelIds, selectSendChannel } from "../lib/contacts/channels";

const routeSrc = readFileSync(new URL("../app/api/workers/group-admin/route.ts", import.meta.url), "utf8");
const resolveSrc = readFileSync(new URL("../lib/mining/resolve.ts", import.meta.url), "utf8");
const proposeSrc = readFileSync(new URL("../app/api/outreach/propose/route.ts", import.meta.url), "utf8");
const partnerImportSrc = readFileSync(new URL("../lib/backfill/partner-import.ts", import.meta.url), "utf8");

/* ── the fake book (the x48-a shape, plus upsert + per-table errors) ── */

type Row = Record<string, unknown>;
type Op = { op: string; table: string; payload?: unknown; filters: unknown[][]; orderBy?: { col: string; ascending: boolean } | null };

function fakeDb(tables: Record<string, Row[]>, opts: { errors?: Record<string, { message: string; code?: string }> } = {}) {
  const ops: Op[] = [];
  let generated = 0;
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const rec: Op = { op: "select", table, filters: [], orderBy: null };
      ops.push(rec);
      const tableError = opts.errors?.[table] ?? null;
      let write: "insert" | "upsert" | "update" | "delete" | null = null;
      let limitN: number | null = null;
      const filtered = () =>
        rows.filter((r) => rec.filters.every((f) => {
          const [m, col, x] = f as [string, string, unknown];
          if (m === "eq") return String(r[col]) === String(x);
          if (m === "gt") return String(r[col]) > String(x);
          if (m === "in") return Array.isArray(x) ? x.map(String).includes(String(r[col])) : true;
          return true;
        }));
      const exec = (): Row[] => {
        if (write === "insert" || write === "upsert") {
          const list = Array.isArray(rec.payload) ? (rec.payload as Row[]) : [rec.payload as Row];
          const out: Row[] = [];
          for (const p of list) {
            // upsert onConflict (tenant_id,alias,company_id) ignoreDuplicates —
            // the company_aliases unique key is honoured, never doubled
            if (write === "upsert" && table === "company_aliases") {
              const dupe = rows.some((r) =>
                String(r.tenant_id) === String(p.tenant_id) &&
                String(r.alias) === String(p.alias) &&
                String(r.company_id) === String(p.company_id));
              if (dupe) continue;
            }
            if (p.id === undefined) p.id = `${table}_${++generated}`;
            rows.push(p);
            out.push(p);
          }
          return out;
        }
        if (write === "update") {
          const matched = filtered();
          for (const r of matched) Object.assign(r, rec.payload as Row);
          return matched;
        }
        if (write === "delete") {
          const matched = filtered();
          for (const r of matched) rows.splice(rows.indexOf(r), 1);
          return matched;
        }
        let out = filtered();
        if (rec.orderBy) {
          const { col, ascending } = rec.orderBy;
          out = [...out].sort((a, b) => {
            const av = String(a[col] ?? ""), bv = String(b[col] ?? "");
            return (av < bv ? -1 : av > bv ? 1 : 0) * (ascending ? 1 : -1);
          });
        }
        if (limitN != null) out = out.slice(0, limitN);
        return out;
      };
      const b: Record<string, unknown> = {};
      for (const m of ["eq", "neq", "is", "in", "not", "or", "gt", "gte", "lt", "lte", "ilike"]) {
        b[m] = (...args: unknown[]) => { rec.filters.push([m, ...args]); return b; };
      }
      b.select = () => b;
      b.order = (col: string, o?: { ascending?: boolean }) => { rec.orderBy = { col, ascending: o?.ascending !== false }; return b; };
      b.limit = (n: number) => { limitN = n; return b; };
      b.insert = (p: unknown) => { rec.op = "insert"; write = "insert"; rec.payload = p; return b; };
      b.upsert = (p: unknown) => { rec.op = "upsert"; write = "upsert"; rec.payload = p; return b; };
      b.update = (p: unknown) => { rec.op = "update"; write = "update"; rec.payload = p; return b; };
      b.delete = () => { rec.op = "delete"; write = "delete"; return b; };
      b.maybeSingle = () => Promise.resolve(tableError ? { data: null, error: tableError } : { data: exec()[0] ?? null, error: null });
      b.single = () => Promise.resolve(tableError ? { data: null, error: tableError } : { data: exec()[0] ?? null, error: null });
      b.then = (ok: (v: unknown) => unknown) =>
        Promise.resolve(tableError ? { data: null, error: tableError } : { data: exec(), error: null }).then(ok);
      return b;
    },
  };
  return { client, ops };
}

const T = "t-1";

/* ═══ 1. set_group ═══ */

function groupTables() {
  return {
    companies: [
      { id: "co-head", tenant_id: T, name: "COSCO SHIPPING", name_normalized: "cosco", domain: "coscoshipping.com", parent_group: null, role: null, can_supply_tonnage: null },
      { id: "co-bulk", tenant_id: T, name: "COSCO SHIPPING Bulk Co., Ltd.", name_normalized: "cosco bulk", domain: "chinabulker.com", parent_group: null, role: "shipowner", can_supply_tonnage: true },
      { id: "co-spe", tenant_id: T, name: "Cosco Shipping Specialized Carriers", name_normalized: "cosco specialized carriers", domain: "coscoshippingspe.nl", parent_group: null, role: "operator", can_supply_tonnage: true },
      { id: "co-other-tenant", tenant_id: "t-2", name: "Alien", name_normalized: "alien", domain: "alien.example", parent_group: null, role: null, can_supply_tonnage: null },
    ] as Row[],
    audit_log: [] as Row[],
  };
}

test("set_group: head+members wired, idempotent, tenant-scoped — and the family query returns the whole group", async () => {
  const tables = groupTables();
  const db = fakeDb(tables);

  // DRY RUN BY DEFAULT — nothing written
  const dry = await setGroup(db.client as never, T, { headCompanyId: "co-head", memberCompanyIds: ["co-bulk", "co-spe"] });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.set, 2, "the dry run reports the would-be write");
  assert.equal(db.ops.filter((o) => o.op === "update" || o.op === "insert").length, 0, "DRY RUN WRITES NOTHING");

  const r = await setGroup(db.client as never, T, { headCompanyId: "co-head", memberCompanyIds: ["co-bulk", "co-spe"] }, { dryRun: false });
  assert.equal(r.refused, null);
  assert.equal(r.set, 2);
  assert.equal(tables.companies.find((c) => c.id === "co-bulk")!.parent_group, "co-head");
  assert.equal(tables.companies.find((c) => c.id === "co-spe")!.parent_group, "co-head");
  // the NEVER-inherit wall at the wiring layer: only parent_group moved —
  // role and can_supply_tonnage are per-subsidiary facts, never group facts
  const bulk = tables.companies.find((c) => c.id === "co-bulk")!;
  assert.equal(bulk.role, "shipowner");
  assert.equal(bulk.can_supply_tonnage, true);
  assert.equal(tables.companies.find((c) => c.id === "co-head")!.parent_group, null, "the head carries no parent pointer");
  assert.equal(tables.audit_log.length, 1, "the apply writes its audit trail");
  assert.equal((tables.audit_log[0].tool_call as { action: string }).action, "set_group");

  // IDEMPOTENT — a second apply writes nothing
  const again = await setGroup(db.client as never, T, { headCompanyId: "co-head", memberCompanyIds: ["co-bulk", "co-spe"] }, { dryRun: false });
  assert.equal(again.already, 2);
  assert.equal(again.set, 0);

  // TENANT-SCOPED — a member from another tenant is not found, named
  const alien = await setGroup(db.client as never, T, { headCompanyId: "co-head", memberCompanyIds: ["co-other-tenant"] }, { dryRun: false });
  assert.match(alien.refused!, /not found on tenant/);
  assert.equal(tables.companies.find((c) => c.id === "co-other-tenant")!.parent_group, null);

  // the family query: a member reads the whole group; an outsider is a family of one
  const fam = await groupFamilyOf(db.client as never, T, "co-bulk");
  assert.equal(fam.headId, "co-head");
  assert.deepEqual([...fam.companyIds].sort(), ["co-bulk", "co-head", "co-spe"]);
  const headFam = await groupFamilyOf(db.client as never, T, "co-head");
  assert.deepEqual([...headFam.companyIds].sort(), ["co-bulk", "co-head", "co-spe"], "the head reads the same family");
  const solo = await groupFamilyOf(db.client as never, "t-2", "co-other-tenant");
  assert.deepEqual(solo.companyIds, ["co-other-tenant"]);
  assert.equal(solo.headId, null);
});

test("set_group: NO NESTED GROUPS — a member that is itself a head, or a head that is itself a member, is REFUSED by name", async () => {
  const tables = groupTables();
  tables.companies.push(
    { id: "co-subhead", tenant_id: T, name: "Sub Head", name_normalized: "sub head", domain: "subhead.example", parent_group: "co-head", role: null, can_supply_tonnage: null },
    { id: "co-submember", tenant_id: T, name: "Sub Member", name_normalized: "sub member", domain: "submember.example", parent_group: "co-subhead", role: null, can_supply_tonnage: null },
  );
  const db = fakeDb(tables);

  const nested = await setGroup(db.client as never, T, { headCompanyId: "co-head", memberCompanyIds: ["co-subhead"] }, { dryRun: false });
  assert.match(nested.refused!, /NO NESTED GROUPS/);
  assert.match(nested.refused!, /co-subhead/, "the refusal NAMES the offending member");
  assert.equal(tables.companies.find((c) => c.id === "co-subhead")!.parent_group, "co-head", "a refusal writes nothing — the pointer is unmoved");

  const headIsMember = await setGroup(db.client as never, T, { headCompanyId: "co-subhead", memberCompanyIds: ["co-bulk"] }, { dryRun: false });
  assert.match(headIsMember.refused!, /itself a member of group co-head/, "a head with a parent pointer is refused — name the ROOT head");

  const selfMember = await setGroup(db.client as never, T, { headCompanyId: "co-head", memberCompanyIds: ["co-head"] }, { dryRun: false });
  assert.match(selfMember.refused!, /its own member/);
});

/* ═══ 2. merge_entities ═══ */

function mergeTables() {
  return {
    companies: [
      // the survivor owns the LIVE mail domain (the SOW's survivor rule)
      { id: "co-live", tenant_id: T, name: "COSCO SHIPPING Bulk Co., Ltd.", role: "shipowner", company_imo: null, domain: "chinabulker.com", country: "CN", fleet_size: null, parent_group: null, can_supply_tonnage: true, sanctions_status: "unknown", classification: null },
      // the WEB domain — enrichment parked the named managers here
      { id: "co-web", tenant_id: T, name: "COSCO SHIPPING Bulk", role: null, company_imo: null, domain: "coscoshippingbulk.com", country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
      // the URL-shaped defect row (its domain_root was a full URL)
      { id: "co-url", tenant_id: T, name: null, role: null, company_imo: null, domain: "bulker.coscoshipping.com", country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
      // the pre-2016 legacy domain of the same desk — status dead
      { id: "co-legacy", tenant_id: T, name: "China COSCO Bulk", role: null, company_imo: null, domain: "chinacoscobulk.com", country: null, fleet_size: null, parent_group: null, can_supply_tonnage: null, sanctions_status: "unknown", classification: null },
    ] as Row[],
    contacts: [
      { id: "c-desk-1", tenant_id: T, company_id: "co-live", name: null, channel_ids: { email: [{ v: "qingdao@chinabulker.com", source: "unipile" }], wa: [], tg: [] } },
      { id: "c-desk-2", tenant_id: T, company_id: "co-live", name: null, channel_ids: { email: [{ v: "tianjin@chinabulker.com", source: "unipile" }], wa: [], tg: [] } },
      { id: "c-bing", tenant_id: T, company_id: "co-web", name: "Bing Wu", channel_ids: { email: [], wa: [{ v: "+86 138 0013 8000", type: "mobile", source: "enrichment_lane" }], tg: [] } },
      // the legacy desk: one live-looking address, one already-bounced one
      { id: "c-legacy-1", tenant_id: T, company_id: "co-legacy", name: null, channel_ids: { email: [{ v: "ops@chinacoscobulk.com", source: "crm_import", status: "deliverable" }], wa: [], tg: [] } },
      { id: "c-legacy-2", tenant_id: T, company_id: "co-legacy", name: null, channel_ids: { email: [{ v: "dead@chinacoscobulk.com", source: "x25-receipt", status: "undeliverable" }], wa: [], tg: [] } },
    ] as Row[],
    company_aliases: [] as Row[],
    company_merges: [] as Row[],
    audit_log: [] as Row[],
  };
}

test("merge_entities: drives the X46.5 instrument — losers repointed+deleted, names AND DOMAINS aliased, dead-lane emails marked legacy but still identity-matched", async () => {
  const tables = mergeTables();
  const db = fakeDb(tables);

  // DRY RUN: reports the blast radius, writes nothing, never calls the instrument
  const dry = await mergeEntities(db.client as never, T, { survivorCompanyId: "co-live", loserCompanyIds: ["co-web", "co-url", "co-legacy"] });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.merge, null, "the instrument is not driven in a dry run");
  assert.equal(dry.emails_marked_legacy, 1, "only the live-looking legacy address would flip — the bounce stays a bounce");
  assert.deepEqual([...dry.dead_domains].sort(), ["bulker.coscoshipping.com", "chinacoscobulk.com", "coscoshippingbulk.com"]);
  assert.equal(db.ops.filter((o) => o.op === "insert" || o.op === "update" || o.op === "delete" || o.op === "upsert").length, 0, "DRY RUN WRITES NOTHING");

  const r = await mergeEntities(db.client as never, T, { survivorCompanyId: "co-live", loserCompanyIds: ["co-web", "co-url", "co-legacy"] }, { dryRun: false });
  assert.equal(r.refused, null, r.errors.join(";"));
  assert.equal(r.errors.length, 0);

  // ── the instrument was DRIVEN: company_merges row, losers deleted, contacts repointed ──
  assert.equal(tables.company_merges.length, 1);
  const mergeRow = tables.company_merges[0];
  assert.equal(mergeRow.survivor_id, "co-live");
  assert.deepEqual(mergeRow.loser_ids, ["co-web", "co-url", "co-legacy"]);
  const mergeInsert = db.ops.findIndex((o) => o.table === "company_merges" && o.op === "insert");
  const loserDelete = db.ops.findIndex((o) => o.table === "companies" && o.op === "delete");
  assert.ok(mergeInsert >= 0 && loserDelete > mergeInsert, "the audit row lands BEFORE the loser delete (the instrument's own guarantee)");
  assert.ok(!tables.companies.some((c) => ["co-web", "co-url", "co-legacy"].includes(c.id as string)), "the loser rows are gone");
  assert.ok(tables.contacts.every((c) => c.company_id === "co-live"), "every contact repointed to the survivor");

  // ── names AND DOMAINS fold to aliases — the gap the instrument does not cover ──
  const aliases = tables.company_aliases.map((a) => [a.alias, a.source]);
  assert.ok(aliases.some(([a, s]) => a === "china cosco bulk" && s === "company_merge"), "the instrument folds loser NAMES");
  assert.ok(!aliases.some(([a]) => a === "cosco bulk"), "the survivor's OWN normalized name is correctly NOT an alias (the instrument's skip rule)");
  for (const d of ["coscoshippingbulk.com", "bulker.coscoshipping.com", "chinacoscobulk.com"]) {
    assert.ok(aliases.some(([a, s]) => a === d && s === "company_merge_domain"), `the web/legacy domain ${d} lands in company_aliases (the X48 gap-fill)`);
  }
  assert.ok(!aliases.some(([a]) => a === "chinabulker.com"), "the survivor's LIVE mail domain is never an alias of itself");

  // ── the dead-lane marker: legacy-domain emails flip, the bounce stands ──
  const legacy1 = tables.contacts.find((c) => c.id === "c-legacy-1")!;
  const entry = (legacy1.channel_ids as { email: { v: string; status?: string; source?: string }[] }).email[0];
  assert.equal(entry.status, "legacy", "the dead-domain email keeps a status marker — outreach never mails a dead lane");
  assert.equal(entry.source, "crm_import", "the canonical entry shape is preserved — only the status flips (fc35977's writer rules)");
  const legacy2 = tables.contacts.find((c) => c.id === "c-legacy-2")!;
  assert.equal((legacy2.channel_ids as { email: { status?: string }[] }).email[0].status, "undeliverable", "a bounce stays the stronger signal");
  assert.equal(r.emails_marked_legacy, 1);
  const desk = tables.contacts.find((c) => c.id === "c-desk-1")!;
  assert.notEqual((desk.channel_ids as { email: { status?: string }[] }).email[0].status, "legacy", "the LIVE mail domain is never marked");

  // ── the send pick refuses the dead lane; identity matching still sees it ──
  assert.equal(selectSendChannel(legacy1.channel_ids as never, "email"), null, "a legacy-only contact has NO send pick");
  const norm = normalizeChannelIds(legacy1.channel_ids as never);
  assert.equal(norm.email!.length, 1, "the entry STAYS — identity matching recognizes it");
  assert.equal(channelEntryKey("email", norm.email![0].v), "ops@chinacoscobulk.com", "the dedup key is unchanged");
  const deskPick = selectSendChannel(desk.channel_ids as never, "email");
  assert.equal(deskPick?.value, "qingdao@chinabulker.com", "the live desk email still picks");

  // ── the ops audit row carries the whole decision ──
  const audit = tables.audit_log.find((a) => (a.tool_call as { action: string }).action === "merge_entities");
  assert.ok(audit, "the merge_entities audit trail");
  assert.deepEqual((audit!.tool_call as { dead_domains: string[] }).dead_domains, ["coscoshippingbulk.com", "bulker.coscoshipping.com", "chinacoscobulk.com"]);
});

/* ═══ 3. re_attribute ═══ */

test("re_attribute: the coscoshippingspe.nl case — rename from signature evidence, old name to aliases with provenance, evidence recorded, idempotent", async () => {
  const tables = {
    companies: [
      { id: "co-spe", tenant_id: T, name: "W.T. Group", name_normalized: "wt group", classification: null },
    ] as Row[],
    company_aliases: [] as Row[],
    audit_log: [] as Row[],
  };
  const db = fakeDb(tables);
  const evidence = 'signature company_as_signed: "Cosco Shipping Specialized Carriers (European HQ) B.V." across 21 inbound, live through Aug 3';

  const dry = await reAttribute(db.client as never, T, { companyId: "co-spe", name: "Cosco Shipping Specialized Carriers (European HQ) B.V.", evidence });
  assert.equal(dry.applied, true, "the dry run reports the would-be apply");
  assert.equal(db.ops.filter((o) => o.op !== "select").length, 0, "DRY RUN WRITES NOTHING");

  const r = await reAttribute(db.client as never, T, { companyId: "co-spe", name: "Cosco Shipping Specialized Carriers (European HQ) B.V.", evidence }, { dryRun: false });
  assert.equal(r.applied, true);
  assert.equal(r.old_name, "W.T. Group");
  const co = tables.companies[0];
  assert.equal(co.name, "Cosco Shipping Specialized Carriers (European HQ) B.V.");
  assert.equal(co.name_normalized, "cosco specialized carriers (european hq)");
  const reAttr = (co.classification as { re_attribution: { old_name: string; evidence: string } }).re_attribution;
  assert.equal(reAttr.old_name, "W.T. Group");
  assert.equal(reAttr.evidence, evidence, "the evidence string is recorded ON the row — quotable");
  assert.deepEqual(
    tables.company_aliases.map((a) => [a.alias, a.source, a.confidence]),
    [["w.t. group", "re_attribution", 1.0]],
    "the old spelling folds to aliases with provenance — a later ingest still attaches",
  );
  assert.equal(tables.audit_log.length, 1);

  const again = await reAttribute(db.client as never, T, { companyId: "co-spe", name: "Cosco Shipping Specialized Carriers (European HQ) B.V.", evidence }, { dryRun: false });
  assert.equal(again.applied, false, "idempotent — already attributed");
  assert.equal(tables.audit_log.length, 1, "a no-op apply writes no second audit row");

  // the guardrails: a domain is not a name; no evidence is a guess
  const asDomain = await reAttribute(db.client as never, T, { companyId: "co-spe", name: "coscoshippingspe.nl", evidence }, { dryRun: false });
  assert.match(asDomain.refused!, /not a company NAME/);
  const noEvidence = await reAttribute(db.client as never, T, { companyId: "co-spe", name: "Anything", evidence: " " }, { dryRun: false });
  assert.match(noEvidence.refused!, /no evidence/);
});

/* ═══ 4. the group-aware contact pick ═══ */

test("the group-wide rank is EXACTLY named+mobile+email > named+email > named+WA-only > role mailbox; dead lanes never rank", () => {
  const namedFull = { id: "p-0", name: "Bing Wu", channel_ids: { email: [{ v: "bing@x.co" }], wa: [{ v: "+90 532 111 22 33", type: "mobile" }] } };
  const namedEmail = { id: "p-1", name: "Susan Li", channel_ids: { email: [{ v: "susan@x.co" }], wa: [] } };
  const namedWa = { id: "p-2", name: "John Eriksen", channel_ids: { email: [], wa: [{ v: "+31 6 1234 5678", type: "mobile" }] } };
  const roleBox = { id: "p-3", name: null, channel_ids: { email: [{ v: "chartering@x.co" }], wa: [] } };
  const legacyOnly = { id: "p-4", name: "Ghost", channel_ids: { email: [{ v: "ops@chinacoscobulk.com", status: "legacy" }], wa: [] } };
  assert.equal(groupContactRank(namedFull), 0);
  assert.equal(groupContactRank(namedEmail), 1);
  assert.equal(groupContactRank(namedWa), 2);
  assert.equal(groupContactRank(roleBox), 3);
  assert.equal(groupContactRank(legacyOnly), null, "a legacy-marked dead lane is not a rankable channel (X48)");
  assert.equal(groupContactRank({ name: null, channel_ids: { email: [], wa: [] } }), null, "the X42.33(e) wall: no channel, no candidate");

  const pick = pickGroupContact([roleBox, namedWa, namedEmail, namedFull, legacyOnly]);
  assert.equal(pick!.best.name, "Bing Wu", "the exact SOW order — the full surface wins");
  assert.deepEqual(pick!.candidates.map((c) => c.rank), [0, 1, 2, 3], "the whole board ranks in the SOW's order");
  assert.ok(!pick!.candidates.some((c) => c.name === "Ghost"), "the dead lane never enters the board");

  // routing: at equal rank the subsidiary whose lane fits the trade wins
  const a = { id: "c-far", company_id: "co-far", name: "A Person", channel_ids: { email: [{ v: "a@far.co" }] } };
  const b = { id: "c-near", company_id: "co-near", name: "B Person", channel_ids: { email: [{ v: "b@near.co" }] } };
  const routed = pickGroupContact([a, b], { preferCompanyIds: ["co-near"] });
  assert.equal(routed!.best.id, "c-near", "equal rank — the hull's own edge company routes the pick");
});

function coscoLaneTables() {
  return {
    companies: [
      { id: "co-head", tenant_id: T, parent_group: null, domain: "coscoshipping.com" },
      { id: "co-bulk", tenant_id: T, parent_group: "co-head", domain: "chinabulker.com" },
      { id: "co-spe", tenant_id: T, parent_group: "co-head", domain: "coscoshippingspe.nl" },
    ] as Row[],
    vessel_contacts: [
      // the hull's ONLY own surface: a role mailbox on the "right" subsidiary
      { id: "vc-1", tenant_id: T, imo: 9001, contact_id: "c-role", company_id: "co-bulk", access_kind: "direct_owner", sign: 1 },
      // a second hull: a company-only edge (nobody on it at all)
      { id: "vc-2", tenant_id: T, imo: 9002, contact_id: null, company_id: "co-bulk", access_kind: "via_broker", sign: 1 },
    ] as Row[],
    contacts: [
      { id: "c-role", tenant_id: T, company_id: "co-bulk", name: null, channel_ids: { email: [{ v: "chartering@chinabulker.com" }], wa: [] } },
      // the named chartering manager with a mobile — on ANOTHER subsidiary of the group
      { id: "c-eriksen", tenant_id: T, company_id: "co-spe", name: "John Eriksen", channel_ids: { email: [{ v: "j.eriksen@coscoshippingspe.nl" }], wa: [{ v: "+31 6 1234 5678", type: "mobile" }] } },
    ] as Row[],
    vessel_ownership: [] as Row[],
  };
}

test("the pick reads the GROUP: the named human with a mobile anywhere in the group outranks the role mailbox on the right subsidiary", async () => {
  const tables = coscoLaneTables();
  const db = fakeDb(tables);
  const lane = await laneForCandidate(db.client as never, T, { imo: 9001, name: "COSCO HULL" });
  assert.equal(lane.status, "direct");
  assert.equal(lane.contact_ids[0], "c-eriksen", "the group's named+mobile+email human leads the surface");
  assert.ok(lane.contact_ids.includes("c-role"), "the hull's own sendable edge stays on the surface");
  assert.equal(lane.named_human, true);
  assert.equal(lane.group!.chosen_company_id, "co-spe", "the chosen subsidiary is STATED");
  assert.deepEqual(lane.group!.head_ids, ["co-head"]);
  assert.equal(lane.group!.rank, "named+mobile+email");
  assert.match(lane.note!, /co-spe/, "the lane note names the subsidiary the pick routed to");
});

test("a group-wide role-mailbox-only outcome is still a lane (the sendable wall) with named_human=false — the X48.2 aim STILL fires", async () => {
  const tables = coscoLaneTables();
  // nobody named anywhere in the group: the manager row goes, the role box stays
  tables.contacts = tables.contacts.filter((c) => c.id !== "c-eriksen");
  const db = fakeDb(tables);

  const lane = await laneForCandidate(db.client as never, T, { imo: 9002, name: "COMPANY-ONLY HULL" });
  assert.equal(lane.status, "direct", "the group's role mailbox IS a sendable channel — the lane upgrades from company-known");
  assert.equal(lane.named_human, false, "but a role mailbox is no named human — group-wide");
  assert.equal(lane.group!.rank, "role/anonymous");
  assert.deepEqual([...lane.company_ids].sort(), ["co-bulk", "co-head", "co-spe"]);

  // the aim trigger: the human-less group companies are aimed for a targeted mine
  const fired: { company_id: string; domains: string[] }[] = [];
  await fireSignatureMineAims(db.client as never, T, [lane], async (aim) => { fired.push(aim); });
  assert.ok(fired.length > 0, "a group-wide role-only outcome counts as no-named-human — the aim fires");
  assert.ok(fired.every((f) => f.domains.length > 0), "every aim carries the company's domain");
});

test("an UNGROUPED company keeps the pre-group behavior — company-known, no group read leaks", async () => {
  const tables = {
    companies: [{ id: "co-solo", tenant_id: T, parent_group: null, domain: "solo.example" }] as Row[],
    vessel_contacts: [{ id: "vc-9", tenant_id: T, imo: 9100, contact_id: null, company_id: "co-solo", access_kind: "via_broker", sign: 1 }] as Row[],
    contacts: [] as Row[],
    vessel_ownership: [] as Row[],
  };
  const db = fakeDb(tables);
  const lane = await laneForCandidate(db.client as never, T, { imo: 9100, name: "LIMNOS" });
  assert.equal(lane.status, "company-known", "the X42.33(e) honesty wall is intact");
  assert.equal(lane.named_human, false);
  assert.equal(lane.group, undefined, "no group — the field stays unset");
});

/* ═══ 5. the outreach ledger: one approach per GROUP per order ═══ */

test("two subsidiaries of one group on one order → a NAMED refusal; different groups (or a dead row) → allowed", () => {
  const group = { head_id: "co-head", member_ids: ["co-bulk", "co-spe"] };
  const base = {
    company: { sanctions_status: "clear" },
    recentOutreach: [],
    activeNegotiations: [],
  };

  // the sister's SENT approach on THIS stem refuses the queueing, by name
  const refused = evaluateGuardrails(
    { counterparty_id: "co-spe", cargo_order_id: "ord-1" },
    {
      ...base,
      group,
      groupRecentOutreach: [{ counterparty_id: "co-bulk", status: "sent", sent_at: "2026-08-01T00:00:00Z", cargo_order_id: "ord-1" }],
    },
  );
  assert.equal(refused.verdict, "block");
  assert.ok(refused.reasons.some((r) => /one approach per group per order \(X48\)/.test(r) && r.includes("co-bulk")), "the refusal NAMES the sister company and the rule");

  // a live proposal by the sister on this stem refuses too — but a BLOCKED or EXPIRED row never went anywhere
  for (const dead of ["blocked", "expired"]) {
    const v = evaluateGuardrails(
      { counterparty_id: "co-spe", cargo_order_id: "ord-1" },
      { ...base, group, groupRecentOutreach: [{ counterparty_id: "co-bulk", status: dead, sent_at: null, created_at: "2026-08-01T00:00:00Z", cargo_order_id: "ord-1" }] },
    );
    assert.equal(v.verdict, "allow", `a ${dead} sister row does not compare notes at the group`);
  }

  // the sister's approach on a DIFFERENT stem does not touch this one
  const otherStem = evaluateGuardrails(
    { counterparty_id: "co-spe", cargo_order_id: "ord-2" },
    { ...base, group, groupRecentOutreach: [{ counterparty_id: "co-bulk", status: "sent", sent_at: "2026-08-01T00:00:00Z", cargo_order_id: "ord-1" }] },
  );
  assert.equal(otherStem.verdict, "allow");

  // a DIFFERENT group entirely on this stem — allowed (the group context keys on parent_group, else the company)
  const differentGroup = evaluateGuardrails(
    { counterparty_id: "co-unrelated", cargo_order_id: "ord-1" },
    { ...base, group: { head_id: "co-other-head", member_ids: ["co-unrelated"] }, groupRecentOutreach: [] },
  );
  assert.equal(differentGroup.verdict, "allow");

  // no group context at all (an unwired counterparty) — the rule stays out of the way
  const solo = evaluateGuardrails(
    { counterparty_id: "co-solo", cargo_order_id: "ord-1" },
    { ...base },
  );
  assert.equal(solo.verdict, "allow");
});

test("the propose door and the copilot door both feed the group context to the guardrail", () => {
  assert.match(proposeSrc, /groupFamilyOf\(db, tenant_id, counterparty_id\)/, "the HTTP door resolves the family");
  assert.match(proposeSrc, /groupRecentOutreach/, "and feeds the OTHER members' outreach on this stem");
  const registrySrc = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
  assert.match(registrySrc, /groupFamilyOf\(ctx\.db, ctx\.tenantId, a\.counterparty_id\)/, "the copilot door runs the SAME group dedup");
});

/* ═══ 6. the risk gate: willingness inherits group-wide, role/can_supply_tonnage NEVER ═══ */

test("a proven member seeds the GROUP — willingness inherits group-wide; the never-inherit list is pinned in the basis", () => {
  const area = RISK_AREAS.ukraine;
  const now = new Date("2026-08-13T00:00:00Z");
  const proven = {
    imo: 111, name: "GROUP SISTER", operator: "Unrelated Registry Op", operator_as_of: null,
    group: [{ key: "grp:co-head", display: "COSCO SHIPPING" }],
    track: { portCalls: [{ area: area.key, at: "2026-07-01T00:00:00Z" }], corridorPresence: [], currentLeg: null },
  };
  const member = {
    imo: 222, name: "GROUP MATE", operator: null, operator_as_of: null,
    group: [{ key: "grp:co-head", display: "COSCO SHIPPING" }],
    track: { portCalls: [], corridorPresence: [], currentLeg: null },
  };
  const outsider = {
    imo: 333, name: "NAME-TWIN", operator: null, operator_as_of: null,
    // NO group key — a name-similar company carries nothing (atlas*/blue* control)
    track: { portCalls: [], corridorPresence: [], currentLeg: null },
  };
  const r = runRiskGate([area], [proven, member, outsider] as never, now);

  assert.equal(r.verdicts.get(111)!.status, "proven");
  assert.ok(r.proven_operators.has("grp:co-head"), "the proven member SEEDS the group key, exactly like a fleet key");

  const inherited = r.verdicts.get(222)!;
  assert.equal(inherited.status, "inherited", "the group-mate inherits the willingness verdict group-wide");
  assert.match(inherited.legs[0].basis, /across the GROUP/);
  assert.match(inherited.legs[0].basis, /role, can_supply_tonnage, operational_status and fleet attribution are per-subsidiary facts and NEVER inherit/,
    "the basis names the never-inherit list on every inherited verdict");

  assert.equal(r.verdicts.get(333)!.status, "unproven", "no group key, no inheritance — name similarity is not a plane");

  // the never-inherit direction, pinned structurally: the candidate type
  // carries NO role/can_supply_tonnage field for the gate to touch — the
  // group key feeds the willingness verdict and nothing else
  const src = readFileSync(new URL("../lib/engine/matching/risk-gates.ts", import.meta.url), "utf8");
  const gateBody = src.slice(src.indexOf("export function runRiskGate"));
  assert.ok(!/can_supply_tonnage|operational_status/.test(gateBody.replace(/NEVER inherit[^`]*/g, "").replace(/\*\s[^*]*never[^*]*\*/gi, "")),
    "runRiskGate never reads or writes role/can_supply_tonnage/operational_status — willingness only");
});

test("groupKeysForImos: the live caller's resolver — a member's head and a head-with-members both key, ungrouped companies key nothing", async () => {
  const tables = {
    vessel_contacts: [
      { id: "vc-a", tenant_id: T, imo: 111, company_id: "co-bulk", sign: 1 },
      { id: "vc-b", tenant_id: T, imo: 222, company_id: "co-head", sign: 1 },
      { id: "vc-c", tenant_id: T, imo: 333, company_id: "co-solo", sign: 1 },
    ] as Row[],
    companies: [
      { id: "co-head", tenant_id: T, name: "COSCO SHIPPING", domain: "coscoshipping.com", parent_group: null },
      { id: "co-bulk", tenant_id: T, name: "COSCO SHIPPING Bulk", domain: "chinabulker.com", parent_group: "co-head" },
      { id: "co-solo", tenant_id: T, name: "Solo Shipping", domain: "solo.example", parent_group: null },
    ] as Row[],
  };
  const db = fakeDb(tables);
  const keys = await groupKeysForImos(db.client as never, T, [111, 222, 333]);
  assert.deepEqual(keys.get(111), [{ key: "grp:co-head", display: "COSCO SHIPPING" }], "the member keys on its head");
  assert.deepEqual(keys.get(222), [{ key: "grp:co-head", display: "COSCO SHIPPING" }], "the head-with-members keys on itself");
  assert.equal(keys.get(333), undefined, "the ungrouped company carries no key");
});

/* ═══ 7. the resolver hook: entity-grade ONLY, atlas-/blue- stay ungrouped ═══ */

test("applyGroupEvidence: the head find-or-creates through the X46.5 attachCompany rungs; parent_group lands; idempotent; nesting refused", async () => {
  const tables = {
    companies: [
      { id: "co-bulk", tenant_id: T, name: "COSCO SHIPPING Bulk Co., Ltd.", name_normalized: "cosco bulk", company_imo: null, country: null, domain: "chinabulker.com", parent_group: null },
      { id: "co-head", tenant_id: T, name: "COSCO SHIPPING", name_normalized: "cosco", company_imo: null, country: null, domain: "coscoshipping.com", parent_group: null },
    ] as Row[],
  };
  const db = fakeDb(tables);

  // the head matched by DOMAIN (the registered-name containment's anchor)
  const r = await applyGroupEvidence(db.client as never, T, "co-bulk", "coscoshipping.com");
  assert.equal(r.applied, true);
  assert.equal(r.head_company_id, "co-head", "the attachCompany domain rung found the existing head — no twin minted");
  assert.equal(r.head_created, false);
  assert.equal(tables.companies.find((c) => c.id === "co-bulk")!.parent_group, "co-head");

  const again = await applyGroupEvidence(db.client as never, T, "co-bulk", "coscoshipping.com");
  assert.equal(again.applied, false);
  assert.equal(again.reason, "already");

  // a NEW head is minted (find-or-create) when the book has no such entity —
  // by its REGISTERED NAME through the name rung
  tables.companies.push({ id: "co-spe", tenant_id: T, name: "Cosco Shipping Specialized Carriers (European HQ) B.V.", name_normalized: "cosco specialized carriers (european hq)", company_imo: null, country: null, domain: "coscoshippingspe.nl", parent_group: null });
  const minted = await applyGroupEvidence(db.client as never, T, "co-spe", "COSCO SHIPPING");
  assert.equal(minted.applied, true);
  assert.equal(minted.head_company_id, "co-head", "the name rung matched — no second COSCO row minted");

  const mintedFresh = await applyGroupEvidence(db.client as never, T, "co-spe", "Brand New Group SA");
  assert.equal(mintedFresh.head_created, true, "an unknown head is minted domain/name-first, never name = domain");
  const newHead = tables.companies.find((c) => c.id === mintedFresh.head_company_id)!;
  assert.ok(newHead, "the minted head row exists");

  // the self-head and the nested refusal
  const self = await applyGroupEvidence(db.client as never, T, "co-head", "coscoshipping.com");
  assert.equal(self.applied, false);
  assert.match(self.reason!, /IS this company/);
});

test("the negative control: name-token similarity NEVER groups — the resolver emits group_head only on entity-grade evidence", () => {
  // the prompt pins the control BY NAME: the book's only other token clusters
  assert.match(resolveSrc, /Name-token similarity is NEVER grouping evidence/);
  assert.match(resolveSrc, /atlas-marine \/ atlasbulk \/ atlasmarinetrade/);
  assert.match(resolveSrc, /blueseas/);
  assert.match(resolveSrc, /bluemarinenav/);
  assert.match(resolveSrc, /EXPLICITLY states a[\s\S]*parent or head entity/, "the bar is an explicit first-party/registry statement");

  // the schema carries the fields as OPTIONAL — a verdict without entity-grade
  // group evidence emits nothing, and nothing writes parent_group without them
  assert.match(resolveSrc, /group_head: z\.string\(\)\.optional\(\)/);
  assert.match(resolveSrc, /if \(verdict\.group_head\) \{/, "the apply is gated on the emitted field — no evidence, no write");
  assert.doesNotMatch(resolveSrc, /group_head.*required/, "never a required field — the model is never forced to invent a group");

  // no new model call rides the group plane: chatJson is called exactly where
  // it was (primary + fallback), the group fields ride the SAME verdict call
  const chatCalls = resolveSrc.match(/chatJson</g) ?? [];
  assert.ok(chatCalls.length <= 1, `the group evidence rides the ONE verdict call (${chatCalls.length} chatJson site)`);

  // the trigger also fires on partner import — through the SAME validation
  assert.match(partnerImportSrc, /applyGroupEvidence\(db, tenantId, companyId, groupHint\)/);
  assert.doesNotMatch(partnerImportSrc, /fill\.parent_group/, "the raw self-FK write is gone — a domain string is not a uuid");

  // and the GROUP plane itself carries no similarity machinery anywhere —
  // the doctrine COMMENTS name the bar, the CODE holds no fuzzy path
  const groupsSrc = readFileSync(new URL("../lib/companies/groups.ts", import.meta.url), "utf8");
  const groupsCode = groupsSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  assert.ok(!/levenshtein|similar|fuzz/i.test(groupsCode), "the group plane has no fuzzy path at all — entity-grade or nothing");
});

test("atlas*/blue* rows stay UNGROUPED: a name-token twin carries no group anywhere in the plane", async () => {
  const tables = {
    companies: [
      { id: "atlas-marine", tenant_id: T, name: "Atlas Marine", name_normalized: "atlas marine", company_imo: null, country: null, domain: "atlas-marine.example", parent_group: null },
      { id: "atlasbulk", tenant_id: T, name: "Atlasbulk", name_normalized: "atlasbulk", company_imo: null, country: null, domain: "atlasbulk.example", parent_group: null },
      { id: "atlasmarinetrade", tenant_id: T, name: "Atlas Marine Trade", name_normalized: "atlas marine trade", company_imo: null, country: null, domain: "atlasmarinetrade.example", parent_group: null },
    ] as Row[],
  };
  const db = fakeDb(tables);
  // the family query over the whole cluster: every one a family of one
  for (const id of ["atlas-marine", "atlasbulk", "atlasmarinetrade"]) {
    const fam = await groupFamilyOf(db.client as never, T, id);
    assert.deepEqual(fam.companyIds, [id], `${id}: ungrouped — shared tokens are not a group`);
    assert.equal(fam.headId, null);
  }
  // and no attachCompany rung JOINS them: atlas-marine's name rung never reaches atlasbulk
  const r = await applyGroupEvidence(db.client as never, T, "atlas-marine", "Atlas Marine");
  assert.equal(r.applied, false, "the named head IS this company — the rungs are exact, never fuzzy");
  assert.ok(!tables.companies.some((c) => c.parent_group != null), "the cluster stays ungrouped");
});

/* ═══ 8. fix_domain_roots ═══ */

test("registrableRoot: the URL defect recomputes; two-level suffixes hold; garbage is null, never guessed", () => {
  assert.equal(registrableRoot("http://bulker.coscoshipping.com"), "coscoshipping.com", "THE live defect shape");
  assert.equal(registrableRoot("https://www.example.co.uk/path?q=1"), "example.co.uk", "scheme+path+two-level suffix");
  assert.equal(registrableRoot("mail.foo.com.tr"), "foo.com.tr");
  assert.equal(registrableRoot("coscoshipping.com"), "coscoshipping.com", "a clean root is itself");
  assert.equal(registrableRoot("chinacoscobulk.com:8080"), "chinacoscobulk.com", "the port goes");
  assert.equal(registrableRoot("not-a-domain"), null);
  assert.equal(registrableRoot(""), null);
});

test("fix_domain_roots: URL-shaped roots recomputed, clean rows untouched — column absent is a NAMED no-op", async () => {
  const tables = {
    companies: [
      { id: "c-1", tenant_id: T, domain_root: "http://bulker.coscoshipping.com" },
      { id: "c-2", tenant_id: T, domain_root: "coscoshipping.com" },
      { id: "c-3", tenant_id: T, domain_root: "https://www.example.co.uk/company" },
      { id: "c-4", tenant_id: T, domain_root: "totally/broken" },
    ] as Row[],
    audit_log: [] as Row[],
  };
  const db = fakeDb(tables);

  const dry = await fixDomainRoots(db.client as never, T);
  assert.equal(dry.fixed, 2, "the dry run reports both would-be fixes");
  assert.equal(dry.unfixable.length, 1);
  assert.equal(db.ops.filter((o) => o.op !== "select").length, 0, "DRY RUN WRITES NOTHING");

  const r = await fixDomainRoots(db.client as never, T, { dryRun: false });
  assert.equal(r.domain_root_column, "present");
  assert.equal(r.fixed, 2);
  assert.equal(tables.companies.find((c) => c.id === "c-1")!.domain_root, "coscoshipping.com", "THE defect: the true root is coscoshipping.com");
  assert.equal(tables.companies.find((c) => c.id === "c-3")!.domain_root, "example.co.uk");
  assert.equal(tables.companies.find((c) => c.id === "c-2")!.domain_root, "coscoshipping.com", "a clean root is never rewritten");
  assert.deepEqual(r.unfixable.map((u) => u.company_id), ["c-4"], "unrescuable rows are reported, never guessed");
  assert.equal(tables.audit_log.length, 1, "the sweep writes its audit trail");

  // the 0079 guard: the column comes from an UNCOMMITTED migration — absent
  // means a named no-op, never a crash
  const absentDb = fakeDb({ companies: [] as Row[] }, { errors: { companies: { message: "Could not find the 'domain_root' column of 'companies' in the schema cache", code: "PGRST204" } } });
  const absent = await fixDomainRoots(absentDb.client as never, T, { dryRun: false });
  assert.equal(absent.domain_root_column, "absent", "the named no-op");
  assert.equal(absent.fixed, 0);
  assert.equal(absent.errors.length, 0, "no crash, no error spam — reported as absent");
});

/* ═══ 9. the worker wiring (the email-repair / contact-dedup precedent) ═══ */

test("the worker is secret-gated, dry-run-by-default, NO cron shape, heartbeat under its own name, in NEITHER vercel.json NOR the WORKERS registry", () => {
  assert.match(routeSrc, /x-ingest-secret/, "the ingest-secret gate");
  assert.match(routeSrc, /body\.dry_run \?\? true/, "DEFAULT DRY RUN — an apply is an explicit dry_run:false");
  assert.match(routeSrc, /withHeartbeat\("group-admin"/, "the heartbeat lands under the worker's own name");
  assert.doesNotMatch(routeSrc, /export\s+async\s+function\s+GET/, "no cron-shaped GET — nothing for vercel.json to call");
  for (const action of ["set_group", "merge_entities", "re_attribute", "fix_domain_roots"]) {
    assert.match(routeSrc, new RegExp(`z\\.literal\\("${action}"\\)`), `the ${action} action`);
  }

  // the contact-dedup precedent, pinned: a one-off ops instrument is in
  // NEITHER the cron list NOR the WORKERS registry — ops-incidents.test.ts
  // binds that registry to vercel.json EXACTLY
  const crons = (JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { crons: { path: string }[] }).crons;
  assert.ok(!crons.some((c) => c.path.includes("group-admin")), "one-off, no cron — fired by ops");
  const anomaliesSrc = readFileSync(new URL("../app/api/ops/anomalies/route.ts", import.meta.url), "utf8");
  const registered = [...anomaliesSrc.matchAll(/\{\s*worker:\s*"([^"]+)",\s*cron:/g)].map((m) => m[1]);
  assert.ok(!registered.includes("group-admin"), "not in WORKERS — the registry IS vercel.json's cron list (parity is enforced, and this worker has no cron)");
});

test("no new migration was needed: the group plane rides 0077's parent_group + company_aliases and 0110's company_merges", () => {
  const mig77 = readFileSync(new URL("../supabase/migrations/0077_company_identity_links.sql", import.meta.url), "utf8");
  assert.match(mig77, /alter table companies add column if not exists parent_group uuid references companies\(id\)/, "the plane already exists — populated ZERO times before X48");
  assert.match(mig77, /create table if not exists company_aliases \(/);
  const mig110 = readFileSync(new URL("../supabase/migrations/0110_company_identity_merge.sql", import.meta.url), "utf8");
  assert.match(mig110, /create table if not exists company_merges \(/, "the merge audit ledger the instrument writes");
});
