-- 0036: X1.7 give-to-get + X8.1 consent, enforced where it can actually hold
-- (session `ui`, 2026-07-26).
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THIS IS A MIGRATION AND NOT A CHANGE TO `authenticateRead`
-- ─────────────────────────────────────────────────────────────────────────
-- Market-Execution-SOW X1.7 says participation is "Enforced in
-- `authenticateRead` claims, not in copy." The second half is right and the
-- first half cannot hold on its own.
--
-- 0033's `market_read` policies grant SELECT to role `authenticated` with the
-- single predicate `is_released = true` — i.e. to every authenticated tenant.
--
-- PostgREST is a parallel door onto every table. A tenant that has signed
-- nothing and connected nothing holds a valid Supabase JWT, and
--
--     GET /rest/v1/market_fixtures?is_released=eq.true&select=*
--
-- returns the entire released market plane without touching a Next.js route.
-- An API-layer gate cannot see that request. This is the same lesson 0026 was
-- written for and recorded in HANDOFF: RLS scopes rows, grants scope writes,
-- and a route check is not a boundary.
--
-- So the gate lives in the policy. `authenticateRead` still computes and
-- exposes the same predicate — not to enforce it, but so a gated tenant gets
-- an explanation instead of an empty array. Silent zero rows would read as
-- "the market is quiet", which is the worst possible failure for a product
-- whose entire promise is liquidity.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHAT "PARTICIPATING" MEANS
-- ─────────────────────────────────────────────────────────────────────────
-- Two conditions, ANDed, both from the SOW:
--   X8.1  the tenant has accepted the participation agreement
--         (`tenants.market_terms_accepted_at is not null`)
--   X1.7  the tenant has a connected ingesting inbox — contribution, not
--         volume. The knob exists so free-riding can be priced later; v1 asks
--         only that the pipe is open.
--
-- Read-your-own-contribution is NOT carved out. A tenant's own rows are in its
-- private plane, which this migration does not touch; `market_*` is by
-- construction the pooled, de-identified projection, and there is nothing in
-- it a non-participant is entitled to.

create or replace function market_participation_ok()
returns boolean
language sql
stable
as $$
  select
    exists (
      select 1 from tenants
      where id = current_tenant_id()
        and market_terms_accepted_at is not null
    )
    and exists (
      select 1 from channel_accounts
      where tenant_id = current_tenant_id()
        and status = 'active'
    );
$$;

comment on function market_participation_ok() is
  'X1.7 + X8.1 give-to-get gate: accepted participation terms AND at least one active ingesting inbox. Called from the market_* read policies, because PostgREST reaches those tables without passing through any API route. Deliberately NOT security definer: tenants (0026) and channel_accounts (0002) are both scoped to current_tenant_id(), so the caller sees exactly its own rows and the function needs no elevated rights.';

-- No recursion: `tenants` and `channel_accounts` policies read neither
-- `market_*` nor each other.

-- ─────────────────────────────────────────────────────────────────────────
-- Re-assert the four read policies with the gate.
--
-- `drop policy if exists` first, per the 42710 rule in tests/migrations.test.ts
-- (a bare `create policy` fails on re-apply, and this file must be re-runnable).
-- ─────────────────────────────────────────────────────────────────────────
drop policy if exists market_read on market_tonnage;
create policy market_read on market_tonnage
  for select to authenticated using (is_released = true and market_participation_ok());

drop policy if exists market_read on market_cargoes;
create policy market_read on market_cargoes
  for select to authenticated using (is_released = true and market_participation_ok());

drop policy if exists market_read on market_negos;
create policy market_read on market_negos
  for select to authenticated using (is_released = true and market_participation_ok());

drop policy if exists market_read on market_fixtures;
create policy market_read on market_fixtures
  for select to authenticated using (is_released = true and market_participation_ok());

-- Belt and braces: 0033 already revoked DML, but this file is where a future
-- reader looks to understand who may touch the market plane, and a revoke that
-- is not visible next to the policy is a revoke someone will assume away.
revoke insert, update, delete on market_tonnage  from anon, authenticated;
revoke insert, update, delete on market_cargoes  from anon, authenticated;
revoke insert, update, delete on market_negos    from anon, authenticated;
revoke insert, update, delete on market_fixtures from anon, authenticated;

-- ─────────────────────────────────────────────────────────────────────────
-- The consent timestamp is not self-writable.
--
-- Without this, a tenant PATCHes `tenants` through PostgREST, sets its own
-- `market_terms_accepted_at`, and has "signed" the participation agreement
-- without ever seeing it — which defeats X8.1's whole point ("a signup gate,
-- not a buried clause") and would be indistinguishable from real consent in
-- any later dispute. 0026 already revoked `tenants` DML from `authenticated`;
-- restated here because THIS is the migration that gives that column meaning.
-- ─────────────────────────────────────────────────────────────────────────
revoke insert, update, delete on tenants from anon, authenticated;

comment on column tenants.market_terms_accepted_at is
  'X8.1. Written only by the service role, through the consent route, after a human accepted the agreement, never by a tenant JWT. Consent a party can set for itself is not consent.';
