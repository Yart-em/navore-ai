import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * RLS ratchet (Phase 6 security review, session `ui`).
 *
 * The bug class this exists to stop: Supabase grants `authenticated` table-wide
 * DML on `public` by default, so a bare `for all using (tenant_id = ...)`
 * policy scopes ROWS but leaves a tenant free to write any COLUMN of its own
 * rows. PostgREST is a parallel door onto every table, so a secret-gated API
 * route is no protection — the review found a tenant could approve its own
 * outreach (bypassing the sanctions screen and the human gate), promote itself
 * to `owner`, and settle its own commission invoice with a negative payment.
 *
 * Migrations 0011 and 0025 each documented this trap in a comment and then
 * fixed only their own table. That is exactly the failure a lint prevents.
 *
 * THIS IS A RATCHET, NOT A CLEAN BILL. The allowlist below freezes the tables
 * that were already tenant-writable when the review ran; it does not bless
 * them. Its job is to stop NEW tables joining the list. Removing an entry (by
 * adding a revoke in a migration) is always safe; adding one requires a reason
 * in this file, reviewed by a human.
 */

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), "../supabase/migrations");

/**
 * Tables carrying `tenant_id` that still allow tenant DML, as of 0026.
 *
 * Most are lower-risk than the ones 0026 closed: a tenant can rewrite its OWN
 * rows, which is a data-integrity and self-attestation problem rather than a
 * confidentiality leak. Several are inputs to controls or quality metrics
 * (`fixtures.audited`/`disputed`, `evidence.quarantined`,
 * `contacts.sanctions_status`, `matching_candidates.outcome`) and should be
 * revoked as their owning sessions confirm no code writes them as
 * `authenticated`. Do not bulk-revoke without that check — service-role writes
 * bypass grants, tenant-client writes do not.
 */
const TENANT_WRITABLE_ALLOWLIST = new Set([
  // `channel_accounts` and `ingested_events` left this list in 0028 (session
  // `eval`): both are read by `lib/ingest/store.ts` to decide which tenant owns
  // an inbound message, so tenant DML on them was a cross-tenant READ primitive,
  // not merely a self-attestation one. See the migration header.
  "cargo_orders", "chat_messages", "chat_threads",
  "client_profiles", "companies", "contacts", "context_assemblies",
  "corrections", "estimates", "evidence", "evidence_facets", "fixtures",
  "flip_conditions", "golden_cases", "laytime_calcs",
  "logical_sources", "matching_candidates", "matching_runs", "messages",
  "negotiation_rounds", "negotiations", "quote_indications",
  "relationship_notes", "sof_documents", "stage_outcomes", "thread_state",
  "watch_prefs",
]);

function corpus(): string {
  return readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql")).sort()
    .map((f) => readFileSync(join(MIGRATIONS, f), "utf8"))
    .join("\n");
}

/**
 * Tables whose CREATE carries a tenant_id column → they hold tenant data.
 *
 * The terminator must accept `) partition by range (...)` as well as `);` —
 * an earlier version of this regex only matched the latter, so every
 * PARTITIONED table (messages, evidence, audit_log, vessel_positions) ran on
 * past its own closing paren and swallowed the NEXT table's body. That made
 * `vessel_positions` look like it carried a tenant_id (it does not: imo, ts,
 * geo, speed, destination) and produced a confident false positive.
 */
function tenantTables(sql: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /create table (?:if not exists )?(\w+)\s*\(([\s\S]*?)\n\)\s*(?:partition by[^;]*)?;/g;
  for (let m = re.exec(sql); m; m = re.exec(sql)) {
    if (/\btenant_id\b/.test(m[2])) out.set(m[1], m[2]);
  }
  return out;
}

function revokedFromAuthenticated(sql: string): Set<string> {
  const out = new Set<string>();
  const re = /revoke[^;]*?\bon\s+(\w+)\s+from[^;]*?authenticated/gi;
  for (let m = re.exec(sql); m; m = re.exec(sql)) out.add(m[1]);
  return out;
}

test("no NEW tenant table may be left writable by `authenticated` (ratchet)", () => {
  const sql = corpus();
  const revoked = revokedFromAuthenticated(sql);
  const offenders = [...tenantTables(sql).keys()]
    .filter((t) => !revoked.has(t) && !TENANT_WRITABLE_ALLOWLIST.has(t));

  assert.deepEqual(
    offenders, [],
    `These tables carry tenant_id but never revoke DML from \`authenticated\`, so a tenant JWT ` +
    `can rewrite any column of its own rows straight through PostgREST:\n  ${offenders.join("\n  ")}\n` +
    `Add \`revoke insert, update, delete on <table> from anon, authenticated;\` in a migration ` +
    `(writes should go through the service-role client, which bypasses grants). ` +
    `If tenant writes are genuinely required, add the table to TENANT_WRITABLE_ALLOWLIST with a reason.`,
  );
});

test("the allowlist only shrinks — an entry that is now revoked must be removed", () => {
  const sql = corpus();
  const revoked = revokedFromAuthenticated(sql);
  const stale = [...TENANT_WRITABLE_ALLOWLIST].filter((t) => revoked.has(t));
  assert.deepEqual(
    stale, [],
    `Fixed — now delete these from TENANT_WRITABLE_ALLOWLIST so the ratchet keeps them fixed:\n  ${stale.join("\n  ")}`,
  );
});

/**
 * 0001 applies its policies through two `do $$ … foreach t in array[…]` blocks.
 * Naming a table is not enough to know WHICH policy it got — an earlier version
 * of this lint matched any quoted name in the file and flagged six tables that
 * are actually tenant-isolated. Parse the block that contains `read_all` and
 * read only its array.
 */
function readAllTables(sql: string): Set<string> {
  const out = new Set<string>();
  for (const block of sql.split(/do \$\$/)) {
    if (!/create policy read_all/.test(block)) continue;
    const arr = /array\[([\s\S]*?)\]/.exec(block);
    if (!arr) continue;
    for (const m of arr[1].matchAll(/'(\w+)'/g)) out.add(m[1]);
  }
  for (const m of sql.matchAll(/create policy read_all on (\w+)/g)) out.add(m[1]);
  return out;
}

test("a table holding tenant data never sits behind the reference-plane `read_all` policy", () => {
  const sql = corpus();
  // `read_all` is `using (auth.role() = 'authenticated')` — every tenant reads
  // every row. Correct for the reference plane (vessels, ports, routes), fatal
  // for anything with a tenant_id. This is how cp_clauses leaked every desk's
  // negotiating positions until 0026.
  const readAll = readAllTables(sql);
  const offenders = [...tenantTables(sql).keys()].filter(
    (t) => readAll.has(t) && !new RegExp(`drop policy if exists read_all on ${t}\\b`).test(sql),
  );
  assert.deepEqual(
    offenders, [],
    `Tenant-data tables still exposed by the reference-plane read_all policy — every tenant ` +
    `reads every row:\n  ${offenders.join("\n  ")}`,
  );
});

test("every table that holds tenant data has RLS enabled somewhere", () => {
  const sql = corpus();
  const enabled = new Set<string>();
  const re = /alter table (\w+) enable row level security/gi;
  for (let m = re.exec(sql); m; m = re.exec(sql)) enabled.add(m[1]);
  // 0001 enables RLS through a `foreach t in array[...]` loop, so collect those too.
  for (const m of sql.matchAll(/'(\w+)'/g)) enabled.add(m[1]);

  // `tenants` holds no tenant_id of its own (it IS the tenant), so it is not in
  // tenantTables — and that is precisely why C1 went unnoticed: the root table
  // of the whole isolation model had no RLS at all. Check it explicitly.
  const mustHaveRls = new Set([...tenantTables(sql).keys(), "tenants", "desks", "users"]);
  const missing = [...mustHaveRls].filter((t) => !enabled.has(t));
  assert.deepEqual(
    missing, [],
    `RLS never enabled — Postgres SILENTLY ALLOWS these, which is how \`tenants\` was readable ` +
    `and deletable by every customer until 0026:\n  ${missing.join("\n  ")}`,
  );
});
