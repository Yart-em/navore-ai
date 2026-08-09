-- X45 — fleet enumeration. The vendor's ownership endpoint has NO working
-- company filter (probe-verified 2026-08-10: company_name/company/company_imo
-- all silently ignored — the dwt_max class), but it pages the full directory
-- via meta.next at zero marginal cost (free-unlimited on the reports sub).
-- So the company→fleet index is OURS: pull the directory, key it locally.
-- Reference plane: shared across tenants, select for authenticated,
-- writes service-role only (the vessel_ownership precedent).

create table if not exists ownership_directory (
  imo                      bigint primary key,
  registered_name          text,
  beneficial_owner         text,
  beneficial_owner_imo     bigint,
  beneficial_owner_country text,
  operator                 text,
  operator_imo             bigint,
  operator_country         text,
  technical_manager        text,
  technical_manager_imo    bigint,
  commercial_manager       text,
  commercial_manager_imo   bigint,
  flag                     text,
  built_year               integer,
  dwt                      numeric,
  modified_at              text,
  fetched_at               timestamptz not null default now()
);

comment on table ownership_directory is
  'X45: the vendor ownership dump, pulled whole (~100-200k rows, free) because no server-side company filter exists. The company→fleet index is local: match party names/IMOs here.';

create index if not exists ownership_directory_cm_lower  on ownership_directory (lower(commercial_manager));
create index if not exists ownership_directory_op_lower  on ownership_directory (lower(operator));
create index if not exists ownership_directory_bo_lower  on ownership_directory (lower(beneficial_owner));
create index if not exists ownership_directory_cm_imo    on ownership_directory (commercial_manager_imo) where commercial_manager_imo is not null;
create index if not exists ownership_directory_op_imo    on ownership_directory (operator_imo) where operator_imo is not null;
create index if not exists ownership_directory_bo_imo    on ownership_directory (beneficial_owner_imo) where beneficial_owner_imo is not null;

alter table ownership_directory enable row level security;
drop policy if exists ownership_directory_read on ownership_directory;
create policy ownership_directory_read on ownership_directory
  for select to authenticated using (true);
-- no insert/update/delete policies: service-role only, by construction

-- the pull's cursor + freshness (one row per reference sync kind)
create table if not exists reference_syncs (
  key         text primary key,
  cursor      bigint not null default 0,
  rows_total  integer not null default 0,
  completed_at timestamptz,
  updated_at  timestamptz not null default now()
);
alter table reference_syncs enable row level security;
drop policy if exists reference_syncs_read on reference_syncs;
create policy reference_syncs_read on reference_syncs
  for select to authenticated using (true);

-- X45.3: the sync stamp on companies (fleet_size exists since 0001)
alter table companies add column if not exists fleet_synced_at timestamptz;
alter table companies add column if not exists fleet_sync_note text;
comment on column companies.fleet_synced_at is 'X45: when sync_company_fleet last ran for this company (the two-clock rule: never confused with when the fleet was heard about).';
comment on column companies.fleet_sync_note is 'X45: the sync verdict — identity tier used, imo/name-keyed counts, rejects. Quotable, like every verdict.';
