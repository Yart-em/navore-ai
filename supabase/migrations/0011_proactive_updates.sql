-- 0011: F10 proactive watcher — updates feed, per-desk prefs, worker cursors.
-- The watcher is CODE, not a model; these tables are its only outputs.
-- Informational only: nothing here triggers an action — actions route through
-- the normal approval-gated flows.

create table if not exists proactive_updates (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  desk_id       uuid not null references desks(id),
  topic         text not null,          -- risk_event | port_congestion | port_da | port_restriction | cell_move
  event_key     text not null,          -- stable per source event — dedupe backbone
  title         text not null,
  body          text not null,          -- deterministic template output, never LLM prose
  severity      smallint not null,      -- 1 info / 2 notable / 3 urgent (single-source caps at 2)
  corroboration jsonb not null,         -- {n_sources, single_source, label}
  relevance     numeric(4,3) not null,  -- score vs THIS desk's footprint at send time
  impact        jsonb,                  -- {method, delta_usd_per_mt, basis, assumed[]} | null = qualitative
  source_refs   jsonb not null,         -- ids into the tables the event came from
  created_at    timestamptz not null default now(),
  read_at       timestamptz,
  -- A desk is never told the same event twice. Plain inserts + explicit 23505
  -- handling in code (invariant #7 — no ON CONFLICT against partial indexes).
  unique (desk_id, event_key)
);
create index if not exists proactive_updates_feed_idx on proactive_updates (desk_id, created_at desc);
create index if not exists proactive_updates_throttle_idx on proactive_updates (desk_id, topic, created_at desc);

alter table proactive_updates enable row level security;
create policy tenant_select on proactive_updates for select using (tenant_id = current_tenant_id());
-- users may mark read; every other column is worker-owned (service role bypasses RLS)
create policy tenant_mark_read on proactive_updates for update
  using (tenant_id = current_tenant_id())
  with check (tenant_id = current_tenant_id());

create table if not exists watch_prefs (
  tenant_id      uuid not null references tenants(id),
  desk_id        uuid not null references desks(id),
  topic          text not null,          -- one row per topic; '*' = desk-wide default
  muted          boolean not null default false,
  cooldown_hours numeric(5,1) not null default 6,
  daily_cap      integer not null default 10,
  quiet_from     smallint,               -- local hour 0-23 (null = no quiet hours)
  quiet_to       smallint,
  tz             text not null default 'UTC',
  updated_at     timestamptz not null default now(),
  primary key (desk_id, topic)
);
alter table watch_prefs enable row level security;
create policy tenant_all on watch_prefs
  using (tenant_id = current_tenant_id())
  with check (tenant_id = current_tenant_id());

-- Worker progress: one cursor per source table. Service-role only (RLS on, no
-- policies) — a tenant has no business reading watcher internals.
create table if not exists watch_cursors (
  source     text primary key,           -- route_risk_events | port_context | market_index_snapshots
  cursor_id  bigint not null default 0,  -- last processed source row id
  updated_at timestamptz not null default now()
);
alter table watch_cursors enable row level security;
