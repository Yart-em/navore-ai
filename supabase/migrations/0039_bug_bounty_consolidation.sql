-- 0039: bug-bounty consolidation (swarm round 1, 2026-07-26).
--
-- Schema half of the day's QA findings:
--  1. release-worker consumption cursors (starvation fix): released_at on the
--     three release sources, advanced for every terminal outcome (fix #9's
--     pattern, applied to the release plane).
--  2. market_contributions.excluded_at: a P&C-flagged contribution is
--     excluded at flip time — it never counts and never ships (X8.2 as the
--     schema comment in 0033 always said).
--  3. matching_candidates.score overflows numeric(6,4) on TCE dollars (X3).
--  4. Poison-message dead-letters: attempts counters on both claim tables.
--  5. CHECK constraints for voyages.status and matching_candidates.kind
--     (the repo convention; comment-only enums are typo-blind).
--  6. tenants.market_terms_version: consent is version-pinned at acceptance,
--     so the gate must be version-pinned at access. NULL = never accepted the
--     CURRENT text → re-gate. Existing acceptors are NOT backfilled to the
--     current version — that would claim they saw text they did not; they
--     re-consent once, honestly.
--  7. market_participation_ok() becomes version-aware, and the four gated
--     read policies are re-asserted here so that any re-run sequence ending
--     at this file restores the gate (0033's plain re-run after 0036 would
--     otherwise silently open the plane).

-- 1. consumption cursors
alter table evidence           add column if not exists released_at timestamptz;
alter table fixtures           add column if not exists released_at timestamptz;
alter table negotiation_rounds add column if not exists released_at timestamptz;

comment on column evidence.released_at is
  'Release-worker cursor (0039): set for every terminal outcome — contributed, '
  'skipped no-key, terminal skip. Rows stay candidates while NULL. Mirrors the '
  'anonymizer fix #9 pattern; a stalled cursor starves the queue.';

-- 2. P&C exclusion of contributions
alter table market_contributions add column if not exists excluded_at timestamptz;

comment on column market_contributions.excluded_at is
  'Set at flip time when the source row is flagged private (X8.2): the '
  'contribution never counts toward corroboration_n and its claims/levels are '
  'stripped from the row. Never cleared — the hatch is pre-embargo only.';

-- 3. TCE dollars overflow numeric(6,4) (max |99.9999|) — every priced X3 run 500'd
alter table matching_candidates alter column score type numeric;

-- 4. poison-message dead-letters (bounded retries, still loud)
alter table extraction_runs       add column if not exists attempts integer not null default 0;
alter table fixture_detection_runs add column if not exists attempts integer not null default 0;

-- 5. enum CHECKs (convention: quote_indications_firmness_ck, chat_threads_kind_ck)
-- GUARDED. `add constraint` has no `if not exists`, so a re-run dies with
-- 42710 — and because the apply file is one transaction, that failure rolls
-- back every later migration in the paste, including the terms-version gate.
-- 0043 already wraps its own copies of these two this way; this file was the
-- original and was never fixed. Artem hit it applying 0039-0046.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'voyages_status_ck') then
    alter table voyages add constraint voyages_status_ck
      check (status in ('fixed','ballast','loading','laden','discharging','complete')) not valid;
    alter table voyages validate constraint voyages_status_ck;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'matching_candidates_kind_ck') then
    alter table matching_candidates add constraint matching_candidates_kind_ck
      check (kind in ('vessel','cargo')) not valid;
  end if;
end $$;
alter table matching_candidates validate constraint matching_candidates_kind_ck;

-- 6. version-pinned consent
alter table tenants add column if not exists market_terms_version text;
comment on column tenants.market_terms_version is
  'The MARKET_TERMS_VERSION the firm accepted (X8.1). NULL = never accepted '
  'the current text → the gate closes until re-consent. Deliberately not '
  'backfilled: claiming they saw text they did not is not consent.';

-- 7. version-aware gate + policy re-assertion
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

comment on function market_participation_ok() is
  'X1.7 + X8.1 give-to-get gate, version-pinned (0039): accepted the CURRENT '
  'participation terms AND at least one active ingesting inbox. The version '
  'string is mirrored from lib/market/terms.ts and must move with it — a terms '
  'bump without a migration is a gate that still honours the old text.';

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
