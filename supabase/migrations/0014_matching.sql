-- 0011: matching runs + candidate outcomes (SOW F4).
-- The funnel is preserved server-side too: every run stores its per-stage
-- counts and every dropped candidate with its reason. The outcome field is
-- the "precision against reality" metric — pursued / ignored / fixed, per
-- candidate, per desk.

create table if not exists matching_runs (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  cargo_order_id uuid references cargo_orders(id),
  requirement    jsonb not null,
  stages         jsonb not null,            -- {spec:{in,out}, laycan:{in,out}, dropped:[{name,stage,reason}]}
  engine_version text not null default 'funnel-v1',
  graph_version  text,
  created_at     timestamptz not null default now()
);
alter table matching_runs enable row level security;
drop policy if exists tenant_isolation on matching_runs;
create policy tenant_isolation on matching_runs using (tenant_id = current_tenant_id());

create table if not exists matching_candidates (
  id           uuid primary key default gen_random_uuid(),
  run_id       uuid not null references matching_runs(id) on delete cascade,
  tenant_id    uuid not null references tenants(id),
  imo          bigint references vessels(imo),
  name         text not null,
  score        numeric(6,4),
  eta_date     date,
  ballast_nm   integer,
  flags        jsonb not null default '[]'::jsonb,
  enrichment   jsonb,                       -- {sanctions_status, fixture_history, vessel_class}
  outcome      text not null default 'proposed',   -- proposed | pursued | ignored | fixed
  outcome_at   timestamptz,
  outcome_by   uuid references users(id),
  constraint matching_candidates_outcome_ck
    check (outcome in ('proposed','pursued','ignored','fixed'))
);
create index if not exists matching_candidates_run_idx on matching_candidates (run_id, score desc);
create index if not exists matching_candidates_outcome_idx on matching_candidates (tenant_id, outcome);
alter table matching_candidates enable row level security;
drop policy if exists tenant_isolation on matching_candidates;
create policy tenant_isolation on matching_candidates using (tenant_id = current_tenant_id());
