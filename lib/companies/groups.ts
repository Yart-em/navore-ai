/**
 * X48 — the GROUP half: the counterparty group plane. `companies.parent_group`
 * (self-FK, 0077) was populated ZERO times book-wide while COSCO sat as 16
 * company rows. The taxonomy from the SOW, and what lives here:
 *
 *   1. same entity, several domains → HARD MERGE via the X46.5 instrument
 *      (mergeCompanies — driven here, never rewritten): the survivor owns the
 *      LIVE mail domain; the web/legacy domains fold into company_aliases
 *      (mergeCompanies folds loser NAMES only — the domains are the gap this
 *      fills), and emails on a dead/legacy domain keep a `status: "legacy"`
 *      channel marker so outreach never mails a dead lane while identity
 *      matching still recognizes it;
 *   2. genuine subsidiaries with different books → GROUP LINK via
 *      parent_group, NEVER a merge (folding an agent into a shipowner poisons
 *      can_supply_tonnage);
 *   3. mis-attribution on the live lane → RE-ATTRIBUTE from signature/registry
 *      evidence (company_as_signed outranks whatever the resolver guessed);
 *   4. contact dedup — fc35977, not here.
 *
 * Group semantics, explicit (the SOW governs):
 *   - INHERITS group-wide: sanctions/risk willingness (the X40.5c doctrine
 *     lifted from fleets to groups — lib/engine/matching/risk-gates.ts) and
 *     relationship-history visibility ("we know COSCO" is group knowledge);
 *   - NEVER inherits: role, can_supply_tonnage, operational_status, fleet
 *     attribution — those are per-subsidiary facts, and nothing in this file
 *     copies them;
 *   - grouping evidence is ENTITY-LEVEL ONLY (registered name, signature
 *     company_as_signed, LLM+web verification). Name-token similarity NEVER
 *     groups: atlas-marine/atlasbulk/atlasmarinetrade and blueseas/
 *     bluemarinenav are almost certainly unrelated companies each — the
 *     negative control the whole plane is pinned against.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { appendAuditLog } from "@/lib/audit";
import { looksLikeDomain, normalizeCompanyName } from "@/lib/companies/identity";
import { mergeCompanies, type MergeResult } from "@/lib/companies/merge";
import { attachCompany } from "@/lib/discovery/book-first";
import { normalizeChannelIds, phoneType, type ChannelIds } from "@/lib/contacts/channels";

/* ── the registrable root (fix_domain_roots) ── */

/** Two-level public suffixes that occur in this market — the cheap PSL
 *  approximation the enrichment stage-0 already uses (`.com.tr`, `.co.uk`…). */
const TWO_LEVEL_SUFFIXES = new Set([
  "com.tr", "com.br", "com.cy", "com.cn", "com.ua", "com.sg", "com.hk", "com.au",
  "com.ar", "com.mx", "com.eg", "com.sa", "com.pk", "com.my", "com.ph", "com.vn",
  "co.uk", "co.kr", "co.in", "co.jp", "co.za", "co.il", "co.nz", "co.th", "co.id",
  "org.uk", "net.uk", "ac.uk", "gov.uk", "org.tr", "net.tr", "gen.tr", "org.br",
  "com.gr", "org.gr", "net.gr", "com.pt", "com.pl", "com.ro", "com.lb", "com.jo",
]);

/**
 * The registrable root of a stored domain-ish string. The live defect:
 * `http://bulker.coscoshipping.com` — a full URL — sat in companies.domain_root
 * and minted its own row; the true root is coscoshipping.com. Scheme, path,
 * port and credentials are stripped BEFORE the suffix walk. Returns null when
 * nothing domain-like remains (never invent a root).
 */
export function registrableRoot(raw: string): string | null {
  let d = raw.trim().toLowerCase();
  if (!d) return null;
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // scheme — the live defect shape
  d = d.replace(/^\/\//, "");
  d = d.split(/[/?#]/)[0]; // path/query/fragment go
  d = d.split("@").pop() ?? d; // credentials
  d = d.replace(/:\d+$/, ""); // port
  const labels = d.split(".").filter(Boolean);
  if (labels.length < 2) return null;
  if (!/^[a-z0-9.-]+$/.test(labels.join("."))) return null;
  if (labels.length <= 2) return labels.join(".");
  const last2 = labels.slice(-2).join(".");
  if (TWO_LEVEL_SUFFIXES.has(last2)) return labels.slice(-3).join(".");
  return last2;
}

/** The domain part of a stored domain-ish string, WITHOUT walking to the
 *  registrable root — `http://bulker.coscoshipping.com` →
 *  `bulker.coscoshipping.com`. For alias folding and dead-lane matching,
 *  where the exact mail domain is the identity. */
function domainOnly(raw: string): string | null {
  let d = raw.trim().toLowerCase();
  if (!d) return null;
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^\/\//, "");
  d = d.split(/[/?#]/)[0];
  d = (d.split("@").pop() ?? d).replace(/:\d+$/, "");
  return /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(d) ? d : null;
}

/* ── the family read ── */

export interface GroupFamily {
  /** the group head, or null when the company is in no group */
  headId: string | null;
  /** every company pointing at the head (INCLUDING the queried company when it is a member) */
  memberIds: string[];
  /** head + members — the whole family; [companyId] alone when ungrouped */
  companyIds: string[];
}

/**
 * One company's group family. A member reads its head and the head's other
 * members; a head reads its members; an ungrouped company is a family of one.
 * All reads tenant-scoped — a parent_group pointer never crosses tenants.
 */
export async function groupFamilyOf(
  db: SupabaseClient,
  tenantId: string,
  companyId: string,
): Promise<GroupFamily> {
  const { data: co, error } = await db
    .from("companies").select("id, parent_group").eq("tenant_id", tenantId).eq("id", companyId).maybeSingle();
  if (error) throw new Error(`group family read: ${error.message}`);
  if (!co) throw new Error(`group family: company ${companyId} not found on tenant ${tenantId}`);
  const pivot = (co.parent_group as string | null) ?? companyId;
  const { data: members, error: mErr } = await db
    .from("companies").select("id").eq("tenant_id", tenantId).eq("parent_group", pivot).limit(500);
  if (mErr) throw new Error(`group family members read: ${mErr.message}`);
  const memberIds = (members ?? []).map((r) => r.id as string).filter((id) => id !== pivot);
  const isGrouped = co.parent_group != null || memberIds.length > 0;
  if (!isGrouped) return { headId: null, memberIds: [], companyIds: [companyId] };
  return { headId: pivot, memberIds, companyIds: [pivot, ...memberIds] };
}

/* ── set_group ── */

export interface SetGroupResult {
  action: "set_group";
  dry_run: boolean;
  /** the named refusal, when the wiring violates a group rule (nested groups) */
  refused: string | null;
  head_company_id: string;
  member_company_ids: string[];
  /** newly pointed this call */
  set: number;
  /** already pointing at this head — the idempotent no-op */
  already: number;
  /** re-pointed from a DIFFERENT head — named, never silent */
  moved: { company_id: string; from_head: string }[];
  errors: string[];
}

/**
 * Designate the group head and point members' parent_group at it.
 * Validations, all named:
 *   - head and members exist and belong to the tenant;
 *   - the head is not itself a member of another group (head.parent_group is
 *     null) and no member is itself a head with members — NO NESTED GROUPS;
 *     flatten by naming the ROOT head. Depth ≤ 1 makes cycles impossible by
 *     construction;
 *   - idempotent: a member already pointing at this head is counted, not
 *     rewritten.
 */
export async function setGroup(
  db: SupabaseClient,
  tenantId: string,
  input: { headCompanyId: string; memberCompanyIds: string[] },
  opts: { dryRun?: boolean; decidedBy?: string; actor?: string } = {},
): Promise<SetGroupResult> {
  const dryRun = opts.dryRun ?? true;
  const actor = opts.actor ?? "worker:group-admin";
  const memberIds = [...new Set(input.memberCompanyIds)];
  const result: SetGroupResult = {
    action: "set_group", dry_run: dryRun, refused: null,
    head_company_id: input.headCompanyId, member_company_ids: memberIds,
    set: 0, already: 0, moved: [], errors: [],
  };
  if (memberIds.length === 0) { result.refused = "no members given — a group is a head plus at least one member"; return result; }
  if (memberIds.includes(input.headCompanyId)) { result.refused = "the head cannot be its own member"; return result; }

  const { data: rows, error } = await db
    .from("companies").select("id, parent_group").eq("tenant_id", tenantId)
    .in("id", [input.headCompanyId, ...memberIds]).limit(500);
  if (error) throw new Error(`set_group read: ${error.message}`);
  const byId = new Map((rows ?? []).map((r) => [r.id as string, r.parent_group as string | null]));
  const missing = [input.headCompanyId, ...memberIds].filter((id) => !byId.has(id));
  if (missing.length) { result.refused = `not found on tenant ${tenantId}: ${missing.join(", ")}`; return result; }
  const headParent = byId.get(input.headCompanyId) ?? null;
  if (headParent != null) {
    result.refused = `the head ${input.headCompanyId} is itself a member of group ${headParent} — NO NESTED GROUPS; flatten by naming the ROOT head`;
    return result;
  }
  // a member that is itself a head with members is refused
  const { data: nested, error: nErr } = await db
    .from("companies").select("id, parent_group").eq("tenant_id", tenantId).in("parent_group", memberIds).limit(500);
  if (nErr) throw new Error(`set_group nested read: ${nErr.message}`);
  if ((nested ?? []).length > 0) {
    const nestedHeads = [...new Set((nested ?? []).map((r) => r.parent_group as string))];
    result.refused = `member(s) ${nestedHeads.join(", ")} are themselves heads with members — NO NESTED GROUPS; point the members at the ROOT head instead`;
    return result;
  }

  for (const id of memberIds) {
    const cur = byId.get(id) ?? null;
    if (cur === input.headCompanyId) result.already++;
    else if (cur != null) result.moved.push({ company_id: id, from_head: cur });
  }
  const toSet = memberIds.filter((id) => (byId.get(id) ?? null) !== input.headCompanyId);
  if (!dryRun && toSet.length > 0) {
    const { error: uErr } = await db.from("companies").update({ parent_group: input.headCompanyId })
      .eq("tenant_id", tenantId).in("id", toSet);
    if (uErr) { result.errors.push(`set_group write: ${uErr.message}`); return result; }
    result.set = toSet.length;
    await appendAuditLog(db, actor, {
      action: "set_group", tenant_id: tenantId, head_company_id: input.headCompanyId,
      member_company_ids: memberIds, set: result.set, already: result.already, moved: result.moved,
      decided_by: opts.decidedBy ?? "ops",
    }, tenantId);
  } else {
    result.set = toSet.length; // reported in dry run as the would-be write
  }
  return result;
}

/* ── merge_entities ── */

export interface MergeEntitiesResult {
  action: "merge_entities";
  dry_run: boolean;
  refused: string | null;
  survivor_company_id: string;
  loser_company_ids: string[];
  /** the X46.5 instrument's own report — null in a dry run (it writes) */
  merge: MergeResult | null;
  /** loser domains folded into company_aliases — the gap mergeCompanies does not cover (it folds NAMES) */
  domain_aliases_added: string[];
  /** the dead/legacy domains emails were marked against */
  dead_domains: string[];
  /** email channel entries stamped status:"legacy" — the dead-lane marker */
  emails_marked_legacy: number;
  errors: string[];
}

/**
 * Species 1 — same entity, several domains → HARD MERGE. Drives the X46.5
 * mergeCompanies instrument (the 11-table repoint, the fill-in rule, the
 * company_merges audit row), then covers the two gaps the instrument does
 * not:
 *   - loser DOMAINS fold into company_aliases (the web/legacy spellings a
 *     later ingest must still attach on — mergeCompanies folds loser NAMES);
 *   - emails whose domain is a dead/legacy domain keep a `status: "legacy"`
 *     marker on the channel entry — outreach never mails a dead lane
 *     (selectSendChannel refuses them) but identity matching still recognizes
 *     them (the entry stays, the dedup key is unchanged).
 * The dead set defaults to the loser rows' own domains — those rows are being
 * merged BECAUSE they are the same entity's other domains. The survivor's
 * live mail domain is never in it.
 */
export async function mergeEntities(
  db: SupabaseClient,
  tenantId: string,
  input: { survivorCompanyId: string; loserCompanyIds: string[]; deadDomains?: string[] },
  opts: { dryRun?: boolean; decidedBy?: string; actor?: string } = {},
): Promise<MergeEntitiesResult> {
  const dryRun = opts.dryRun ?? true;
  const actor = opts.actor ?? "worker:group-admin";
  const loserIds = [...new Set(input.loserCompanyIds)];
  const result: MergeEntitiesResult = {
    action: "merge_entities", dry_run: dryRun, refused: null,
    survivor_company_id: input.survivorCompanyId, loser_company_ids: loserIds,
    merge: null, domain_aliases_added: [], dead_domains: [], emails_marked_legacy: 0, errors: [],
  };
  if (loserIds.length === 0) { result.refused = "no losers given — a merge is a survivor plus at least one loser"; return result; }
  if (loserIds.includes(input.survivorCompanyId)) { result.refused = "the survivor is also a loser"; return result; }

  const { data: rows, error } = await db
    .from("companies").select("id, name, domain").eq("tenant_id", tenantId)
    .in("id", [input.survivorCompanyId, ...loserIds]).limit(100);
  if (error) throw new Error(`merge_entities read: ${error.message}`);
  const byId = new Map((rows ?? []).map((r) => [r.id as string, r as { id: string; name: string | null; domain: string | null }]));
  const missing = [input.survivorCompanyId, ...loserIds].filter((id) => !byId.has(id));
  if (missing.length) { result.refused = `not found on tenant ${tenantId}: ${missing.join(", ")}`; return result; }

  const survivorDomain = byId.get(input.survivorCompanyId)!.domain?.trim().toLowerCase() ?? null;
  const loserDomains = loserIds
    .map((id) => byId.get(id)!.domain)
    .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
    .map((d) => domainOnly(d))
    .filter((d): d is string => d != null && d !== survivorDomain);
  result.dead_domains = (input.deadDomains ?? loserDomains)
    .map((d) => domainOnly(d))
    .filter((d): d is string => d != null && d !== survivorDomain);
  result.dead_domains = [...new Set(result.dead_domains)];
  result.domain_aliases_added = [...new Set(loserDomains)];

  const deadSet = new Set(result.dead_domains);
  /** the entries a legacy mark WOULD flip: domain in the dead set, status not
   *  already honest (a bounce stays the stronger signal, a marked lane stays marked) */
  const flippable = (rows: { id: string; channel_ids: unknown }[]): number =>
    rows.reduce((n, c) => n + (normalizeChannelIds((c.channel_ids as ChannelIds | null) ?? null).email ?? [])
      .filter((e) => {
        const domain = e.v.split("@")[1]?.toLowerCase();
        return domain != null && deadSet.has(domain) && e.status !== "legacy" && e.status !== "undeliverable";
      }).length, 0);

  // the dry run reports the full blast radius — the losers' contacts have not
  // moved yet, so the read spans survivor + losers
  if (dryRun) {
    const { data: contacts, error: cErr } = await db
      .from("contacts").select("id, channel_ids").eq("tenant_id", tenantId)
      .in("company_id", [input.survivorCompanyId, ...loserIds]).limit(500);
    if (cErr) throw new Error(`merge_entities contacts read: ${cErr.message}`);
    result.emails_marked_legacy = flippable((contacts ?? []) as { id: string; channel_ids: unknown }[]);
    return result;
  }

  // 1. the X46.5 instrument — the 11-table repoint, fill-in, name-alias fold,
  //    and the company_merges audit row BEFORE the loser delete
  result.merge = await mergeCompanies(db, tenantId, input.survivorCompanyId, loserIds, {
    decidedBy: opts.decidedBy ?? "ops",
    rationale: `X48 species 1 (same entity, several domains): survivor owns the LIVE mail domain; web/legacy domains fold to aliases, dead-domain emails keep status:legacy`,
  });

  // 2. the gap mergeCompanies does not cover: loser DOMAINS as aliases
  if (result.domain_aliases_added.length > 0) {
    const { error: aErr } = await db.from("company_aliases").upsert(
      result.domain_aliases_added.map((alias) => ({
        tenant_id: tenantId, company_id: input.survivorCompanyId, alias,
        confidence: 1.0, source: "company_merge_domain",
      })),
      { onConflict: "tenant_id,alias,company_id", ignoreDuplicates: true },
    );
    if (aErr) { result.errors.push(`domain alias fold: ${aErr.message}`); return result; }
  }

  // 3. the dead-lane markers (contacts now repointed onto the survivor)
  const { data: liveContacts, error: lErr } = await db
    .from("contacts").select("id, channel_ids").eq("tenant_id", tenantId)
    .eq("company_id", input.survivorCompanyId).limit(500);
  if (lErr) { result.errors.push(`post-merge contacts read: ${lErr.message}`); return result; }
  let marked = 0;
  for (const c of liveContacts ?? []) {
    const ch = normalizeChannelIds((c.channel_ids as ChannelIds | null) ?? null);
    let changed = false;
    const next = (ch.email ?? []).map((e) => {
      const domain = e.v.split("@")[1]?.toLowerCase();
      if (!domain || !deadSet.has(domain) || e.status === "legacy" || e.status === "undeliverable") return e;
      changed = true;
      marked++;
      return { ...e, status: "legacy" as const };
    });
    if (!changed) continue;
    const { error: uErr } = await db.from("contacts").update({ channel_ids: { ...(c.channel_ids as ChannelIds), email: next } }).eq("id", c.id as string);
    if (uErr) { result.errors.push(`legacy mark ${c.id}: ${uErr.message}`); return result; }
  }
  result.emails_marked_legacy = marked;

  await appendAuditLog(db, actor, {
    action: "merge_entities", tenant_id: tenantId,
    survivor_company_id: input.survivorCompanyId, loser_company_ids: loserIds,
    merge_id: result.merge.mergeId, domain_aliases_added: result.domain_aliases_added,
    dead_domains: result.dead_domains, emails_marked_legacy: result.emails_marked_legacy,
    decided_by: opts.decidedBy ?? "ops",
  }, tenantId);
  return result;
}

/* ── re_attribute ── */

export interface ReAttributeResult {
  action: "re_attribute";
  dry_run: boolean;
  refused: string | null;
  company_id: string;
  old_name: string | null;
  new_name: string;
  /** the old name folded into company_aliases (with provenance), when there was one */
  alias_added: string | null;
  /** false on the idempotent no-op (already carries the name) */
  applied: boolean;
  errors: string[];
}

/**
 * Species 3 — mis-attribution on the live lane. The coscoshippingspe.nl case:
 * the row was named "W.T. Group" while its own signature evidence says
 * "Cosco Shipping Specialized Carriers (European HQ) B.V." — signature
 * company_as_signed outranks whatever the resolver guessed. The old name
 * folds into company_aliases with provenance (a later ingest of the wrong
 * spelling still attaches), and the evidence string is recorded ON the row
 * (classification.re_attribution) — quotable like every other verdict.
 */
export async function reAttribute(
  db: SupabaseClient,
  tenantId: string,
  input: { companyId: string; name: string; evidence: string },
  opts: { dryRun?: boolean; decidedBy?: string; actor?: string } = {},
): Promise<ReAttributeResult> {
  const dryRun = opts.dryRun ?? true;
  const actor = opts.actor ?? "worker:group-admin";
  const newName = input.name.trim();
  const result: ReAttributeResult = {
    action: "re_attribute", dry_run: dryRun, refused: null,
    company_id: input.companyId, old_name: null, new_name: newName,
    alias_added: null, applied: false, errors: [],
  };
  if (!newName) { result.refused = "no name given"; return result; }
  if (looksLikeDomain(newName)) { result.refused = `a domain is not a company NAME (X46.5 defect 3): ${newName}`; return result; }
  if (!input.evidence.trim()) { result.refused = "no evidence given — a re-attribution without its quote is a guess (signature company_as_signed / registry)"; return result; }

  const { data: co, error } = await db
    .from("companies").select("id, name, classification").eq("tenant_id", tenantId).eq("id", input.companyId).maybeSingle();
  if (error) throw new Error(`re_attribute read: ${error.message}`);
  if (!co) { result.refused = `company ${input.companyId} not found on tenant ${tenantId}`; return result; }
  result.old_name = (co.name as string | null) ?? null;
  if (result.old_name === newName) return result; // idempotent — already attributed

  const oldAlias = result.old_name != null && !looksLikeDomain(result.old_name)
    ? normalizeCompanyName(result.old_name) : null;
  result.alias_added = oldAlias && oldAlias !== normalizeCompanyName(newName) ? oldAlias : null;

  if (dryRun) { result.applied = true; return result; }

  const classification = (co.classification as Record<string, unknown> | null) ?? {};
  const { error: uErr } = await db.from("companies").update({
    name: newName,
    name_normalized: normalizeCompanyName(newName),
    classification: {
      ...classification,
      re_attribution: {
        old_name: result.old_name, new_name: newName, evidence: input.evidence,
        decided_by: opts.decidedBy ?? "ops", decided_at: new Date().toISOString(),
      },
    },
  }).eq("id", input.companyId);
  if (uErr) { result.errors.push(`re_attribute write: ${uErr.message}`); return result; }

  if (result.alias_added) {
    const { error: aErr } = await db.from("company_aliases").upsert(
      [{ tenant_id: tenantId, company_id: input.companyId, alias: result.alias_added, confidence: 1.0, source: "re_attribution" }],
      { onConflict: "tenant_id,alias,company_id", ignoreDuplicates: true },
    );
    if (aErr) { result.errors.push(`alias fold: ${aErr.message}`); return result; }
  }
  result.applied = true;
  await appendAuditLog(db, actor, {
    action: "re_attribute", tenant_id: tenantId, company_id: input.companyId,
    old_name: result.old_name, new_name: newName, evidence: input.evidence,
    alias_added: result.alias_added, decided_by: opts.decidedBy ?? "ops",
  }, tenantId);
  return result;
}

/* ── fix_domain_roots ── */

export interface FixDomainRootsResult {
  action: "fix_domain_roots";
  dry_run: boolean;
  /** uniform with the other actions — this sweep never refuses, it reports */
  refused: string | null;
  /** the 0079 column guard: applied to prod, absent from committed migrations —
   *  an absent column is a NAMED NO-OP, never a crash */
  domain_root_column: "present" | "absent";
  scanned: number;
  fixed: number;
  /** rows whose domain_root was already a clean root */
  already_root: number;
  /** rows the root computation could not rescue — reported, never guessed */
  unfixable: { company_id: string; domain_root: string }[];
  errors: string[];
}

/** PostgREST/Postgres shapes of "the column is not there" — schema-cache miss
 *  (PGRST204) or undefined column (42703). */
const ABSENT_COLUMN_RE = /schema cache|PGRST204|42703|does not exist/i;

/**
 * Sweep companies.domain_root for non-root values (a stored URL — contains
 * '://' or '/'), recompute the registrable root with the repo's PSL-approx,
 * update. GUARD: the domain_root column comes from the uncommitted 0079 file
 * (applied to prod) — every read/write degrades to a named no-op when the
 * column is absent.
 */
export async function fixDomainRoots(
  db: SupabaseClient,
  tenantId: string,
  opts: { dryRun?: boolean; actor?: string } = {},
): Promise<FixDomainRootsResult> {
  const dryRun = opts.dryRun ?? true;
  const actor = opts.actor ?? "worker:group-admin";
  const result: FixDomainRootsResult = {
    action: "fix_domain_roots", dry_run: dryRun, refused: null, domain_root_column: "present",
    scanned: 0, fixed: 0, already_root: 0, unfixable: [], errors: [],
  };
  const { data: rows, error } = await db
    .from("companies").select("id, domain_root").eq("tenant_id", tenantId)
    .not("domain_root", "is", null).limit(1000);
  if (error) {
    if (ABSENT_COLUMN_RE.test(error.message)) {
      result.domain_root_column = "absent";
      return result; // the named no-op — 0079's column is a prod-only shape
    }
    throw new Error(`fix_domain_roots read: ${error.message}`);
  }
  const malformed = (rows ?? []).filter((r) => {
    const d = String(r.domain_root ?? "");
    return d.includes("://") || d.includes("/");
  });
  result.scanned = (rows ?? []).length;
  result.already_root = result.scanned - malformed.length;
  for (const r of malformed) {
    const root = registrableRoot(String(r.domain_root));
    if (!root || root === r.domain_root) {
      result.unfixable.push({ company_id: r.id as string, domain_root: String(r.domain_root) });
      continue;
    }
    if (!dryRun) {
      const { error: uErr } = await db.from("companies").update({ domain_root: root }).eq("id", r.id as string);
      if (uErr) {
        if (ABSENT_COLUMN_RE.test(uErr.message)) { result.domain_root_column = "absent"; return result; }
        result.errors.push(`${r.id}: ${uErr.message}`);
        continue;
      }
    }
    result.fixed++;
  }
  if (!dryRun && result.fixed > 0) {
    await appendAuditLog(db, actor, {
      action: "fix_domain_roots", tenant_id: tenantId,
      scanned: result.scanned, fixed: result.fixed, unfixable: result.unfixable,
    }, tenantId);
  }
  return result;
}

/* ── the group contact surface (X48.2 read path) ── */

export const GROUP_RANK_LABELS = ["named+mobile+email", "named+email", "named+wa-only", "role/anonymous"] as const;

export interface GroupContactCandidate {
  id: string;
  company_id: string | null;
  name: string | null;
  /** 0 named+mobile+email · 1 named+email · 2 named+WA-only · 3 role/anonymous */
  rank: number;
  why: string;
}

/**
 * The group-wide contact rank — the SOW's board order: named+mobile+email >
 * named+email > named+WA-only > role mailbox. Returns null when the contact
 * has NO sendable channel at all (the X42.33(e) wall applies group-wide too).
 * Dead lanes never rank: undeliverable (X25.5) and legacy (X48) emails and
 * X37's wrong_channel/wrong_contact verdicts are as unpickable here as at the
 * send worker.
 */
export function groupContactRank(c: { name?: string | null; channel_ids?: unknown }): number | null {
  const raw = (c.channel_ids ?? {}) as Record<string, unknown>;
  const ch = normalizeChannelIds(c.channel_ids as ChannelIds | null);
  const dead = (s?: string) => s === "undeliverable" || s === "legacy";
  const unpickable = (s?: string) => s === "wrong_channel" || s === "wrong_contact";
  const emails = (ch.email ?? []).filter((e) => !dead(e.status) && !unpickable(e.reply_status));
  const mobiles = (ch.wa ?? []).filter((e) => !unpickable(e.reply_status) && ((e.type ?? "unknown") === "mobile" || phoneType(e.v) === "mobile"));
  const anyWa = (ch.wa ?? []).filter((e) => !unpickable(e.reply_status));
  const tel = Array.isArray(raw.tel) ? raw.tel.length : 0;
  const tg = (ch.tg ?? []).length;
  const named = typeof c.name === "string" && c.name.trim().length > 0;
  if (named && mobiles.length > 0 && emails.length > 0) return 0;
  if (named && emails.length > 0) return 1;
  if (named && mobiles.length > 0) return 2;
  if (emails.length > 0 || anyWa.length > 0 || tel > 0 || tg > 0) return 3;
  return null;
}

/**
 * The group's best contact surface across a family. Routes to the subsidiary
 * whose lane fits the trade when distinguishable: at equal rank, a contact on
 * one of `preferCompanyIds` (the companies THIS hull's edges point at) wins.
 */
export function pickGroupContact(
  contacts: { id: string; company_id?: string | null; name?: string | null; channel_ids?: unknown }[],
  opts: { preferCompanyIds?: string[] } = {},
): { best: GroupContactCandidate; candidates: GroupContactCandidate[] } | null {
  const prefer = new Set(opts.preferCompanyIds ?? []);
  const candidates = contacts
    .map((c): GroupContactCandidate | null => {
      const rank = groupContactRank(c);
      if (rank == null) return null;
      return {
        id: c.id, company_id: (c.company_id as string | null) ?? null,
        name: (c.name as string | null) ?? null, rank, why: GROUP_RANK_LABELS[rank],
      };
    })
    .filter((c): c is GroupContactCandidate => c != null);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) =>
    a.rank - b.rank
    || Number(prefer.has(b.company_id ?? "")) - Number(prefer.has(a.company_id ?? ""))
    || (a.name ?? "").localeCompare(b.name ?? "")
    || (a.id < b.id ? -1 : 1),
  );
  return { best: candidates[0], candidates };
}

export interface GroupSurface {
  head_ids: string[];
  family_company_ids: string[];
  best: GroupContactCandidate;
  candidates: GroupContactCandidate[];
}

/**
 * The contact surface of the GROUP(S) a hull's edge companies belong to, in
 * three batched reads (edge rows → heads+members → contacts). Returns null
 * when no edge company is wired into a group — the common case, costing two
 * empty reads. Entity-wired groups only: parent_group pointers, never name
 * similarity.
 */
export async function groupContactSurface(
  db: SupabaseClient,
  tenantId: string,
  edgeCompanyIds: string[],
  opts: { contactLimit?: number } = {},
): Promise<GroupSurface | null> {
  if (edgeCompanyIds.length === 0) return null;
  const { data: edgeRows, error: eErr } = await db
    .from("companies").select("id, parent_group").eq("tenant_id", tenantId).in("id", edgeCompanyIds).limit(100);
  if (eErr) throw new Error(`group surface edge read: ${eErr.message}`);
  const pointerHeads = new Set((edgeRows ?? []).map((r) => r.parent_group as string | null).filter((x): x is string => x != null));
  // an edge company can itself BE a head — its members point at it
  const { data: outward, error: oErr } = await db
    .from("companies").select("id, parent_group").eq("tenant_id", tenantId).in("parent_group", edgeCompanyIds).limit(500);
  if (oErr) throw new Error(`group surface outward read: ${oErr.message}`);
  const heads = new Set(pointerHeads);
  for (const r of outward ?? []) heads.add(r.parent_group as string);
  if (heads.size === 0) return null;
  const headIds = [...heads];
  const { data: members, error: mErr } = await db
    .from("companies").select("id").eq("tenant_id", tenantId).in("parent_group", headIds).limit(500);
  if (mErr) throw new Error(`group surface members read: ${mErr.message}`);
  const familyIds = [...new Set([...headIds, ...(members ?? []).map((r) => r.id as string)])];
  if (familyIds.length < 2) return null;
  const { data: contacts, error: cErr } = await db
    .from("contacts").select("id, company_id, name, channel_ids").eq("tenant_id", tenantId)
    .in("company_id", familyIds).limit(opts.contactLimit ?? 200);
  if (cErr) throw new Error(`group surface contacts read: ${cErr.message}`);
  const pick = pickGroupContact((contacts ?? []) as { id: string; company_id?: string | null; name?: string | null; channel_ids?: unknown }[], { preferCompanyIds: edgeCompanyIds });
  if (!pick) return null;
  return { head_ids: headIds, family_company_ids: familyIds, best: pick.best, candidates: pick.candidates };
}

/* ── the resolve/import trigger: entity-grade group evidence ── */

export interface ApplyGroupResult {
  applied: boolean;
  head_company_id: string | null;
  head_created: boolean;
  /** the named reason when not applied (already set / self-head / nested refusal) */
  reason: string | null;
}

/**
 * Set parent_group from ENTITY-GRADE evidence: the head is find-or-created
 * through the X46.5 attachCompany rungs (company_imo → domain →
 * name_normalized — identity rungs, never fuzzy), then the same validation
 * as the admin worker applies (no nested groups, idempotent). The evidence
 * bar is named at every call site: a parent/head entity stated by the
 * company's OWN site/registry, or a partner-import parent hint. Name-token
 * similarity alone NEVER reaches this function.
 */
export async function applyGroupEvidence(
  db: SupabaseClient,
  tenantId: string,
  companyId: string,
  headNameOrDomain: string,
): Promise<ApplyGroupResult> {
  const head = await attachCompany(db, tenantId, { name: headNameOrDomain });
  if (head.companyId === companyId) {
    return { applied: false, head_company_id: null, head_created: false, reason: "the named head IS this company — a head carries no parent pointer" };
  }
  const { data: rows, error } = await db
    .from("companies").select("id, parent_group").eq("tenant_id", tenantId).in("id", [companyId, head.companyId]).limit(10);
  if (error) throw new Error(`group evidence read: ${error.message}`);
  const byId = new Map((rows ?? []).map((r) => [r.id as string, r.parent_group as string | null]));
  const headParent = byId.get(head.companyId) ?? null;
  if (headParent != null) {
    return { applied: false, head_company_id: head.companyId, head_created: head.created, reason: `the head is itself a member of group ${headParent} — NO NESTED GROUPS; name the ROOT head` };
  }
  const cur = byId.get(companyId);
  if (cur === undefined) throw new Error(`group evidence: company ${companyId} not found on tenant ${tenantId}`);
  if (cur === head.companyId) {
    return { applied: false, head_company_id: head.companyId, head_created: head.created, reason: "already" };
  }
  // the member must not itself be a head with members
  const { data: nested, error: nErr } = await db
    .from("companies").select("id").eq("tenant_id", tenantId).eq("parent_group", companyId).limit(1);
  if (nErr) throw new Error(`group evidence nested read: ${nErr.message}`);
  if ((nested ?? []).length > 0) {
    return { applied: false, head_company_id: head.companyId, head_created: head.created, reason: "this company is itself a head with members — NO NESTED GROUPS" };
  }
  const { error: uErr } = await db.from("companies").update({ parent_group: head.companyId }).eq("id", companyId);
  if (uErr) throw new Error(`group evidence write: ${uErr.message}`);
  return { applied: true, head_company_id: head.companyId, head_created: head.created, reason: null };
}

/* ── the risk gate's group keys (X40.5c doctrine lifted to groups) ── */

/**
 * The group inheritance keys for a set of hulls: each hull's positive-sign
 * company edges resolve their parent_group pointers (a member's head, or the
 * company itself when it IS a head with members) into `grp:<head id>` keys.
 * The gate seeds a proven hull's keys and lets group-mates inherit the
 * WILLINGNESS verdict — sanctions/risk willingness ONLY; role,
 * can_supply_tonnage, operational_status and fleet attribution are
 * per-subsidiary facts and never cross.
 */
export async function groupKeysForImos(
  db: SupabaseClient,
  tenantId: string,
  imos: number[],
): Promise<Map<number, { key: string; display: string }[]>> {
  const out = new Map<number, { key: string; display: string }[]>();
  if (imos.length === 0) return out;
  const { data: edges, error: eErr } = await db
    .from("vessel_contacts").select("imo, company_id").eq("tenant_id", tenantId)
    .in("imo", imos).gt("sign", 0).not("company_id", "is", null).limit(500);
  if (eErr) throw new Error(`group keys edge read: ${eErr.message}`);
  const companyIds = [...new Set((edges ?? []).map((r) => r.company_id as string))];
  if (companyIds.length === 0) return out;
  const { data: cos, error: cErr } = await db
    .from("companies").select("id, name, domain, parent_group").eq("tenant_id", tenantId).in("id", companyIds).limit(500);
  if (cErr) throw new Error(`group keys company read: ${cErr.message}`);
  // companies that ARE heads (someone points at them)
  const { data: pointedAt, error: pErr } = await db
    .from("companies").select("parent_group").eq("tenant_id", tenantId).in("parent_group", companyIds).limit(500);
  if (pErr) throw new Error(`group keys head read: ${pErr.message}`);
  const headSet = new Set((pointedAt ?? []).map((r) => r.parent_group as string));
  const pointerHeads = (cos ?? []).map((r) => r.parent_group as string | null).filter((x): x is string => x != null);
  const allHeadIds = [...new Set([...headSet, ...pointerHeads])];
  const { data: headRows, error: hErr } = allHeadIds.length
    ? await db.from("companies").select("id, name, domain").eq("tenant_id", tenantId).in("id", allHeadIds).limit(500)
    : { data: [], error: null };
  if (hErr) throw new Error(`group keys head display read: ${(hErr as { message: string }).message}`);
  const displayOf = new Map((headRows ?? []).map((r) => [r.id as string, ((r.name as string | null) ?? (r.domain as string | null) ?? (r.id as string))]));
  const headFor = new Map<string, string>();
  for (const c of cos ?? []) {
    const head = (c.parent_group as string | null) ?? (headSet.has(c.id as string) ? (c.id as string) : null);
    if (head) headFor.set(c.id as string, head);
  }
  for (const e of edges ?? []) {
    const head = headFor.get(e.company_id as string);
    if (!head) continue;
    const key = `grp:${head}`;
    const list = out.get(e.imo as number) ?? [];
    if (!list.some((k) => k.key === key)) list.push({ key, display: displayOf.get(head) ?? key });
    out.set(e.imo as number, list);
  }
  return out;
}
