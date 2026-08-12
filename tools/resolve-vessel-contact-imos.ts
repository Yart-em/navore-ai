#!/usr/bin/env tsx
/**
 * X46.7 — the vessel-contact resolver/promoter: company_contacts rows that
 * claim a hull (vessel_name set) are resolved and promoted to vessel_contacts
 * (lib/contacts/company-contacts.ts — unique vessels.name, then the curated
 * alias mirror; ambiguous stays, named). The bulk resolve-or-move of the
 * EXISTING null-imo rows is migration 0113's job; this is the ongoing pass.
 *
 * DRY-RUN by default. `--write` executes. Per tenant: --tenant <id>.
 *
 * Usage: npx tsx tools/resolve-vessel-contact-imos.ts --tenant <id> [--write]
 */
import { createClient } from "@supabase/supabase-js";
import { readFileSync } from "node:fs";

// .env.local, loaded by hand (tools don't get Next's env)
for (const line of readFileSync(new URL("../.env.local", import.meta.url), "utf8").split("\n")) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}

import { promoteCompanyContacts } from "../lib/contacts/company-contacts";

async function main() {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const tenantIdx = args.indexOf("--tenant");
  const tenantId = tenantIdx >= 0 ? args[tenantIdx + 1] : null;
  if (!tenantId) {
    console.error("usage: npx tsx tools/resolve-vessel-contact-imos.ts --tenant <id> [--write]");
    process.exit(1);
  }
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const stats = await promoteCompanyContacts(db as never, tenantId, { write });
  console.log(`${stats.scanned} company_contacts row(s) claiming a hull`);
  for (const k of stats.kept) console.log(`  KEEP  ${k} — no unique hull match (stays company-grade)`);
  for (const e of stats.errors) console.error(`  ERROR ${e}`);
  console.log(
    write
      ? `promoted ${stats.promoted}, already-linked duplicates removed ${stats.already_linked}, kept ${stats.kept.length}`
      : `dry-run: would promote ${stats.promoted}, keep ${stats.kept.length} — pass --write`,
  );
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
