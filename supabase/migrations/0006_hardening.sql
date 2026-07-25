-- 0006: hardening pass (external review fixes)
-- 3/4. k-anonymity wall + tenant-private golden cases enforced in the DATABASE,
--      not just in the worker:
drop policy if exists read_all on market_observations;          -- service-role only
drop policy if exists read_all on market_index_snapshots;
create policy published_only on market_index_snapshots
  for select using (is_published);                              -- sub-k rows never readable
drop policy if exists read_all on golden_cases;
create policy golden_scoped on golden_cases
  for select using (tenant_id is null or tenant_id = current_tenant_id());

-- 9. anonymizer starvation cursor:
alter table evidence add column if not exists anonymized_at timestamptz;

-- 10. extraction batch claiming (cron + manual POST can collide):
create table if not exists extraction_runs (
  message_id     uuid primary key,
  started_at     timestamptz not null default now(),
  completed_at   timestamptz,
  evidence_count integer
);
alter table extraction_runs enable row level security;          -- service-role only

-- 13. echo-chamber guard: per-account identity for own-origin detection
alter table channel_accounts add column if not exists identity jsonb;  -- {emails:[], handles:[]}

-- 14. NULL-imo alias duplicates hardening:
create unique index if not exists vessel_aliases_pending_uidx
  on vessel_aliases (alias) where imo is null;

-- class-grain snapshots get their own column (no arbitrary representative cell):
alter table market_index_snapshots add column if not exists vessel_class text;

-- unassigned events need operational visibility + a reprocess path:
create table if not exists unassigned_events (
  id                 bigint generated always as identity primary key,
  provider           text not null,
  provider_account_id text,
  provider_event_id  text,
  raw_ref            text,
  received_at        timestamptz,
  created_at         timestamptz not null default now(),
  reprocessed_at     timestamptz
);
alter table unassigned_events enable row level security;        -- service-role only

-- 6. seed beachhead class-level market cells (route_id null until regions are mapped):
insert into market_cells (vessel_class, route_id, base_half_life_hours)
select v.cls, null, 96 from (values ('supramax'), ('ultramax'), ('panamax')) as v(cls)
where not exists (select 1 from market_cells where route_id is null);
