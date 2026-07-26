-- 0035: the voyage execution spine (Market-Execution-SOW X5.1) — one row per
-- ongoing job: fixture → CP terms + itinerary legs + living status + the
-- thread the job lives in (chat-first IA: one thread per voyage).
--
-- legs is the plan-vs-actual board: [{port, unlocode, purpose, nm, eta_plan,
-- eta_forecast}]. eta_plan is computed at creation from the CP itinerary;
-- eta_forecast is rewritten by the progress worker (X5.3) from the latest
-- AIS fix. cp_terms carries the contract numbers the detectors need (speed,
-- handling rate, demurrage/day, laycan + cancelling) — never guessed: absent
-- terms are absent, and the detectors say which they lacked.

create table if not exists voyages (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  desk_id      uuid references desks(id),          -- 0032 convention: nullable, never guessed
  fixture_id   uuid references fixtures(id),
  vessel_imo   bigint,
  vessel_name  text,
  cp_terms     jsonb not null default '{}'::jsonb,
  legs         jsonb not null default '[]'::jsonb,
  status       text not null default 'fixed',      -- fixed | ballast | loading | laden | discharging | complete
  thread_ref   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists voyages_active_idx on voyages (tenant_id, status) where status <> 'complete';
create index if not exists voyages_imo_idx on voyages (vessel_imo) where status <> 'complete';
-- one ACTIVE voyage per fixture (a new one may follow after complete)
create unique index if not exists voyages_one_active_per_fixture on voyages (tenant_id, fixture_id) where status <> 'complete';

alter table voyages enable row level security;
drop policy if exists tenant_isolation on voyages;
create policy tenant_isolation on voyages using (tenant_id = current_tenant_id());
revoke insert, update, delete on voyages from anon, authenticated;

comment on table voyages is
  'X5.1: the ongoing-job spine. fixture_id → cp_terms + itinerary legs + '
  'living status. Progress recompute (X5.3) rewrites eta_forecast from AIS; '
  'the four watcher topics (X5.4) read this board, never a model.';
