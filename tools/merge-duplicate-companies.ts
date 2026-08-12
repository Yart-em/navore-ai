#!/usr/bin/env tsx
/**
 * X46.5 — the duplicate-company backfill: every tenant's same-domain groups
 * (the 16 redundant rows the GMZ audit counted) collapse through
 * mergeCompanies with chooseSurvivor picking the keeper (vessel links →
 * company_imo → most contacts). Every merge lands in company_merges with the
 * repoint map — auditable and reversible.
 *
 * DRY-RUN by default — prints the groups and the chosen survivor per group.
 * `--write` executes. One tenant at a time: `--tenant <id>`.
 *
 * Usage: npx tsx tools/merge-duplicate-companies.ts --tenant <id> [--write]
 */
import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";

// .env.local, loaded by hand (tools don't get Next's env)
for (const line of readFileSync(new URL("../.env.local", import.meta.url), "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}

import { chooseSurvivor, mergeCompanies } from "../lib/companies/merge";

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const tenantIdx = args.indexOf("--tenant");
  const tenantId = tenantIdx >= 0 ? args[tenantIdx + 1] : null;
  if (!tenantId) {
    console.error("usage: npx tsx tools/merge-duplicate-companies.ts --tenant <id> [--write]");
    process.exit(1);
  }
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

  // the whole book, paged — the defect being repaired is a windowed read
  const companies: { id: string; name: string | null; domain: string | null; company_imo: number | null }[] = [];
  let after: string | null = null;
  for (;;) {
    let q = db
      .from("companies")
      .select("id, name, domain, company_imo")
      .eq("tenant_id", tenantId)
      .order("id")
      .limit(1000);
    if (after) q = q.gt("id", after);
    const { data, error } = await q;
    if (error) throw new Error(`companies page: ${error.message}`);
    const rows = (data ?? []) as { id: string; name: string | null; domain: string | null; company_imo: number | null }[];
    companies.push(...rows);
    if (rows.length < 1000) break;
    after = rows[rows.length - 1].id;
  }
  console.log(`${companies.length} companies on tenant ${tenantId}`);

  const groups = new Map<string, typeof companies>();
  for (const c of companies) {
    if (!c.domain) continue;
    const g = groups.get(c.domain) ?? [];
    g.push(c);
    groups.set(c.domain, g);
  }
  const dupes = [...groups.entries()].filter(([, g]) => g.length > 1);
  console.log(`${dupes.length} duplicate-domain group(s)`);

  let merged = 0;
  for (const [domain, group] of dupes) {
    const ids = group.map((c) => c.id);
    const choice = await chooseSurvivor(db, tenantId, ids);
    console.log(`\n${domain}: ${group.map((c) => `${c.id} (${c.name ?? "—"})`).join(" · ")}`);
    console.log(`  ${choice.rationale}`);
    if (!write) continue;
    const r = await mergeCompanies(db, tenantId, choice.survivorId, choice.loserIds, {
      decidedBy: "backfill",
      rationale: `X46.5 duplicate-domain backfill (${domain}): ${choice.rationale}`,
    });
    merged++;
    console.log(`  merged: ${JSON.stringify(r.repointed)} filled=${Object.keys(r.filled).join(",") || "none"} aliases=${r.aliasesAdded.join(",") || "none"}`);
  }
  console.log(write ? `\n${merged} group(s) merged` : "\ndry-run — pass --write to execute");
}

main().catch((e) => { console.error(e); process.exit(1); });
