-- 0062: sieve_verdicts — the X18.2a sieve's judged rows, content-hashed.
-- The sieve nominates, never promotes: a 'fits' verdict routes the row into
-- the normal enrichment pipeline where real data confirms or kills it.
-- (row_hash, criteria_hash) is the idempotency key — only the daily delta
-- (new or content-changed rows under new criteria) is re-analyzed.

create table if not exists sieve_verdicts (
  row_hash       text not null,        -- sha256 of the typed row content
  criteria_hash  text not null,        -- sha256 of the rubric — a new plan re-judges
  imo            bigint,
  vessel_name    text,
  verdict        text not null,        -- fits | fails | cannot_tell
  failed_on      text[] not null default '{}',
  reason         text,
  missing_fields text[] not null default '{}',
  model_id       text not null,        -- drift forensics, same rule as evidence
  judged_at      timestamptz not null default now(),
  primary key (row_hash, criteria_hash)
);

-- Rows derived from the SHARED market plane carry tenant_id null (readable
-- by all); rows derived from a desk's OWN open-tonnage ledger carry that
-- tenant's id — a desk's private positions never leak through the sieve.
alter table sieve_verdicts add column if not exists tenant_id uuid references tenants(id);

alter table sieve_verdicts enable row level security;
drop policy if exists read_all on sieve_verdicts;
drop policy if exists tenant_or_shared on sieve_verdicts;
create policy tenant_or_shared on sieve_verdicts for select
  using (tenant_id is null or tenant_id = current_tenant_id());

comment on table sieve_verdicts is 'X18.2a: criteria-recheck verdicts over rows the deterministic filters dropped. fits = NOMINATION into enrichment, never promotion; cannot_tell carries missing_fields, each mapped to the capability that cures it (the cannot_tell lifecycle is a queue with a cure plan, not a terminal verdict).';

notify pgrst, 'reload schema';
