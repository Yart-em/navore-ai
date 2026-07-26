-- 0043: round-2 bug-bounty follow-ups (swarm round 2).
--
-- 1. fixtures.updated_at: the subs-correction writer (detect-fixtures, batch
--    A2) needs a recency signal the A2b propagator can cursor on — corrections
--    land on OLD fixture rows without touching heard_at, so a 500-row window
--    missed them (X1.5 silently broken for the "fails subs at 48h" case).
--  2. Idempotent re-assertion of 0039's CHECK constraints (bare
--    `add constraint` died on re-run BEFORE the gate function it protects,
--    silently un-pinning consent from the gate on per-file re-runs).
--  3. Re-assert the version-pinned gate + policies again here, so any re-run
--    sequence that reaches this file ends in the gated state — no matter what
--    it passed through.

alter table fixtures add column if not exists updated_at timestamptz not null default now();

-- 2. guarded constraint idiom (Postgres has no add constraint if not exists)
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'voyages_status_ck') then
    alter table voyages add constraint voyages_status_ck
      check (status in ('fixed','ballast','loading','laden','discharging','complete')) not valid;
    alter table voyages validate constraint voyages_status_ck;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'matching_candidates_kind_ck') then
    alter table matching_candidates add constraint matching_candidates_kind_ck
      check (kind in ('vessel','cargo')) not valid;
    alter table matching_candidates validate constraint matching_candidates_kind_ck;
  end if;
end $$;

-- 3. gate re-assertion (same text as 0039, kept in lockstep with
-- lib/market/terms.ts MARKET_TERMS_VERSION)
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
        and market_terms_version = 'market-terms-2026-07-26.2'
    )
    and exists (
      select 1 from channel_accounts
      where tenant_id = current_tenant_id()
        and status = 'active'
    );
$$;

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
