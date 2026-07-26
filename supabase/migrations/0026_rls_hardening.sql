-- 0026: RLS hardening — Phase 6 security review (session `ui`, 2026-07-26).
--
-- Every fix here is ADDITIVE DDL in a new file: no other session's migration is
-- edited. Before writing it, each affected table's code paths were checked —
-- every INSERT/UPDATE/DELETE goes through `supabaseAdmin()` (service role),
-- which bypasses grants entirely, so revoking DML from `authenticated` cannot
-- break a shipped feature. The only RLS reads are SELECTs in /api/admin, which
-- the select policies below preserve.
--
-- THE CLASS OF BUG THIS CLOSES: Supabase grants `authenticated` table-wide DML
-- on `public` by default, so a bare `for all using (tenant_id = ...)` policy
-- scopes ROWS but leaves a tenant free to write any COLUMN of its own rows —
-- and PostgREST is a parallel door onto every table, so a secret-gated API
-- route is no protection at all. 0011 and 0025 each documented this and fixed
-- only their own table; thirty others still carried the pattern.

-- ============================================================
-- C1 (CRITICAL) — `tenants` had NO row-level security whatsoever.
-- It appears in neither RLS loop in 0001 and no later migration touches it.
-- RLS not enabled = silently ALLOWS: any authenticated user could read the
-- entire customer roster (every competing brokerage, by name) and, worse,
-- DELETE or rename other tenants — and `tenant_id` is an FK target for 30+
-- tables, so a delete either cascades or hard-errors the platform.
-- ============================================================
alter table tenants enable row level security;
drop policy if exists tenant_self on tenants;
create policy tenant_self on tenants
  for select using (id = current_tenant_id());
revoke insert, update, delete on tenants from anon, authenticated;

-- ============================================================
-- C2 (CRITICAL) — `cp_clauses` holds TENANT data but sat in 0001's
-- reference-plane array, so it got `read_all: auth.role() = 'authenticated'`.
-- 0006 hardened its three neighbours in that array and missed this one.
-- The columns are `our_position`, `fallbacks`, `dispute_history` — literally
-- where a desk will concede on demurrage, address commission and payment
-- terms. In broking, the most commercially damaging table on the platform.
-- Fix mirrors 0006's `golden_cases` treatment exactly.
-- ============================================================
drop policy if exists read_all on cp_clauses;
drop policy if exists cp_scoped on cp_clauses;
create policy cp_scoped on cp_clauses
  for select using (tenant_id is null or tenant_id = current_tenant_id());
revoke insert, update, delete on cp_clauses from anon, authenticated;

-- ============================================================
-- H1 (HIGH) — `outreach_log` was tenant-WRITABLE, which bypassed the entire
-- human approval gate. The send worker's only checks are `status='approved'`
-- and a non-null `approved_by` ON THE ROW, so one PostgREST insert with those
-- fields set caused real outbound to a real counterparty — skipping the
-- sanctions screen, the cooldown, the contact confirmation and the named-human
-- approval, with nothing in the audit log because the route was never called.
-- ============================================================
drop policy if exists tenant_isolation on outreach_log;
drop policy if exists tenant_read on outreach_log;
create policy tenant_read on outreach_log
  for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on outreach_log from anon, authenticated;

-- ============================================================
-- H2 (HIGH) — `users.role` was self-writable: PATCH your own row to
-- {"role":"owner"} and /api/admin's `canManageRoster` check passes, because it
-- reads authority from the very column the attacker just wrote.
-- SELECT stays (the admin roster page reads it through RLS).
-- ============================================================
drop policy if exists tenant_isolation on users;
drop policy if exists tenant_read on users;
create policy tenant_read on users
  for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on users from anon, authenticated;

-- Same shape: a member could create or rename desks directly.
drop policy if exists tenant_isolation on desks;
drop policy if exists tenant_read on desks;
create policy tenant_read on desks
  for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on desks from anon, authenticated;

-- ============================================================
-- H3 (HIGH) — `commission_ledger` is money, and it was tenant-writable.
-- `amount_usd` is signed and `kind` accepts 'payment', so a tenant could
-- insert a negative payment and read its own invoice as settled — in the API
-- and on the generated PDF. The table's header says "append-only: voids are
-- reversal rows, never deletes"; nothing enforced that until now.
-- ============================================================
drop policy if exists tenant_isolation on commission_ledger;
drop policy if exists tenant_read on commission_ledger;
create policy tenant_read on commission_ledger
  for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on commission_ledger from anon, authenticated;

-- ============================================================
-- M1/M2 — desk-ownership confusion. `desks` is global and FK validation
-- bypasses RLS, so a policy checking only `tenant_id` lets tenant A attach a
-- row to tenant B's desk. 0011 fixed exactly this for `watch_prefs`; these two
-- tables carry a `desk_id` and still had the weaker predicate.
-- ============================================================
drop policy if exists tenant_isolation on flip_conditions;
drop policy if exists tenant_scoped on flip_conditions;
create policy tenant_scoped on flip_conditions
  using (
    tenant_id = current_tenant_id()
    and (desk_id is null or desk_id in (select id from desks where tenant_id = current_tenant_id()))
  )
  with check (
    tenant_id = current_tenant_id()
    and (desk_id is null or desk_id in (select id from desks where tenant_id = current_tenant_id()))
  );

drop policy if exists tenant_isolation on client_profiles;
drop policy if exists tenant_scoped on client_profiles;
create policy tenant_scoped on client_profiles
  using (
    tenant_id = current_tenant_id()
    and desk_id in (select id from desks where tenant_id = current_tenant_id())
  )
  with check (
    tenant_id = current_tenant_id()
    and desk_id in (select id from desks where tenant_id = current_tenant_id())
  );

-- ============================================================
-- M3 — `eval_runs` / `eval_case_results` kept `read_all` from 0001's
-- reference-plane array (0006 hardened `golden_cases` beside them). The eval
-- adapter writes `contributor_hashes` into `model_output`, and the matching
-- plaintext UUIDs live in a golden set whose rows are tenant-null and readable
-- — giving an authenticated tenant matched (uuid, sha256(uuid:ANON_SALT))
-- pairs to brute-force the anonymiser salt offline (single raw SHA-256, no
-- KDF). With the salt, every shared-plane observation de-anonymises to a named
-- competitor. Service-role only, as `market_observations` already is.
-- ============================================================
drop policy if exists read_all on eval_runs;
drop policy if exists read_all on eval_case_results;
revoke insert, update, delete on eval_runs from anon, authenticated;
revoke insert, update, delete on eval_case_results from anon, authenticated;
