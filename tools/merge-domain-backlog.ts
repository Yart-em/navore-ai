#!/usr/bin/env tsx
/**
 * X52.6 — the domain-merge backlog runner. The 2026-08-23 audit counted 23
 * duplicate non-null `companies.domain` groups (up from 16 at X46.5): the
 * backlog is losing the race, and 0122's unique indexes stay WARN-only until
 * it reaches zero. This runner drives the backlog down through the existing
 * instrument — mergeCompanies with chooseSurvivor (lib/companies/merge.ts) —
 * grouped by EXACT domain, never by root (a shared root is a merge-queue
 * candidate, not an identity — X39.3).
 *
 * Modeled on tools/merge-duplicate-companies.ts, two deliberate differences:
 *   - ALL tenants by default (the audit's count is platform-wide);
 *     `--tenant <id>` scopes to one book;
 *   - the per-group plan prints each member with its CONTACT COUNT, so the
 *     survivor choice is reviewable before anything moves.
 *
 * DRY-RUN by default — prints the plan. `--write` executes. Every merge lands
 * in company_merges with the full repoint map (auditable, reversible), and a
 * re-run finds the merged groups gone: idempotent by construction.
 *
 * Usage: npx tsx tools/merge-domain-backlog.ts [--tenant <id>] [--write]
 */
import { createClient } from "@supabase/supabase-js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";

// .env.local, loaded by hand (tools don't get Next's env)
for (const line of readFileSync(new URL("../.env.local", import.meta.url), "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}

import { chooseSurvivor, mergeCompanies } from "../lib/companies/merge";

export interface BacklogCompany {
  id: string;
  tenant_id: string;
  name: string | null;
  domain: string | null;
  company_imo: number | null;
}

/**
 * Exact-domain groups with more than one row, keyed tenant+domain — a merge
 * NEVER crosses tenants, and a null/empty domain groups nothing (the X47.B
 * empty-string join-everything defect's guard: '' is not an identity).
 */
export function groupDuplicateDomains(companies: BacklogCompany[]): Map<string, BacklogCompany[]> {
  const groups = new Map<string, BacklogCompany[]>();
  for (const c of companies) {
    if (!c.domain) continue;
    const key = `${c.tenant_id} ${c.domain}`;
    const g = groups.get(key) ?? [];
    g.push(c);
    groups.set(key, g);
  }
  for (const [key, g] of [...groups]) if (g.length < 2) groups.delete(key);
  return groups;
}

export interface DomainMergePlan {
  tenantId: string;
  domain: string;
  survivorId: string;
  loserIds: string[];
  rationale: string;
  /** company_id → attached contacts (0-filled) — the plan's weight column. */
  contacts: Record<string, number>;
  members: { id: string; name: string | null; company_imo: number | null }[];
}

/** chooseSurvivor + the contact counts the printed plan reviews against. */
export async function planDomainGroup(
  db: SupabaseClient,
  tenantId: string,
  domain: string,
  members: BacklogCompany[],
): Promise<DomainMergePlan> {
  const ids = members.map((c) => c.id);
  const choice = await chooseSurvivor(db, tenantId, ids);
  const { data: contactRows, error } = await db
    .from("contacts")
    .select("company_id")
    .eq("tenant_id", tenantId)
    .in("company_id", ids);
  if (error) throw new Error(`plan contacts read (${domain}): ${error.message}`);
  const contacts: Record<string, number> = {};
  for (const id of ids) contacts[id] = 0;
  for (const r of contactRows ?? []) {
    const cid = r.company_id as string;
    if (cid in contacts) contacts[cid]++;
  }
  return {
    tenantId,
    domain,
    survivorId: choice.survivorId,
    loserIds: choice.loserIds,
    rationale: choice.rationale,
    contacts,
    members: members.map((m) => ({ id: m.id, name: m.name, company_imo: m.company_imo })),
  };
}

export function printPlan(plan: DomainMergePlan): void {
  console.log(`\n${plan.domain} (tenant ${plan.tenantId}):`);
  for (const m of plan.members) {
    const mark = m.id === plan.survivorId ? "SURVIVOR" : "loser";
    console.log(`  ${mark.padEnd(8)} ${m.id}  contacts=${plan.contacts[m.id] ?? 0}  name=${m.name ?? "—"}  imo=${m.company_imo ?? "—"}`);
  }
  console.log(`  ${plan.rationale}`);
}

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const tenantIdx = args.indexOf("--tenant");
  const tenantId = tenantIdx >= 0 ? args[tenantIdx + 1] : null;
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

  // the whole book, paged — the defect being repaired is a windowed read
  const companies: BacklogCompany[] = [];
  let after: string | null = null;
  for (;;) {
    let q = db
      .from("companies")
      .select("id, tenant_id, name, domain, company_imo")
      .order("id")
      .limit(1000);
    if (tenantId) q = q.eq("tenant_id", tenantId);
    if (after) q = q.gt("id", after);
    const { data, error } = await q;
    if (error) throw new Error(`companies page: ${error.message}`);
    const rows = (data ?? []) as BacklogCompany[];
    companies.push(...rows);
    if (rows.length < 1000) break;
    after = rows[rows.length - 1].id;
  }
  console.log(`${companies.length} companies${tenantId ? ` on tenant ${tenantId}` : " (all tenants)"}`);

  const dupes = [...groupDuplicateDomains(companies).entries()].sort(([a], [b]) => a.localeCompare(b));
  console.log(`${dupes.length} duplicate-domain group(s)`);

  let merged = 0;
  for (const [key, group] of dupes) {
    const groupTenant = group[0].tenant_id; // the key's tenant half — a merge never crosses tenants
    const domain = key.slice(groupTenant.length + 1);
    const plan = await planDomainGroup(db, groupTenant, domain, group);
    printPlan(plan);
    if (!write) continue;
    const r = await mergeCompanies(db, groupTenant, plan.survivorId, plan.loserIds, {
      decidedBy: "backfill",
      rationale: `X52.6 domain-merge backlog (${domain}): ${plan.rationale}`,
    });
    merged++;
    console.log(`  merged: ${JSON.stringify(r.repointed)} filled=${Object.keys(r.filled).join(",") || "none"} aliases=${r.aliasesAdded.join(",") || "none"}`);
  }
  console.log(write
    ? `\n${merged} group(s) merged — re-apply 0122 in this window: its guards now find zero groups and create the unique indexes (the ratchet)`
    : "\ndry-run — pass --write to execute");
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
