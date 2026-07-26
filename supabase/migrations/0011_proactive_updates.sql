-- 0011: F10 proactive watcher — durable events, per-desk deliveries, prefs.
-- The watcher is CODE, not a model. Informational only: nothing here triggers
-- an action — actions route through the normal approval-gated flows.
--
-- ARCHITECTURE (v2, after adversarial review): detection is DECOUPLED from
-- delivery. Detected events land in `watch_events` (durable) and the source
-- cursor advances on that write. Delivery is a separate per-desk pass that may
-- be deferred (quiet hours), rate-limited (cooldown/cap) or found irrelevant —
-- and a deferred delivery is RETRIED on later runs until it lands or the event
-- expires, because the event row still exists. The old design advanced the
-- cursor past suppressed events and lost them forever.

-- ============================================================
-- Durable detected events. Cursor advances when these are written.
-- ============================================================
create table if not exists watch_events (
  id            bigint generated always as identity primary key,
  event_key     text not null unique,       -- stable per source row → idempotent detection
  topic         text not null,              -- risk_event | port_congestion | port_da | port_restriction | cell_move
  ports         text[] not null default '{}',   -- UN/LOCODEs the event touches
  port_names    text[] not null default '{}',   -- human names (exact-match against desk footprints)
  regions       text[] not null default '{}',   -- basins the event touches (lane/region match)
  cell_ids      bigint[] not null default '{}',
  route_ids     bigint[] not null default '{}',
  magnitude     numeric(4,3) not null,
  corroboration jsonb not null,
  facts         jsonb not null,
  source_refs   jsonb not null,
  detected_at   timestamptz not null default now(),
  expires_at    timestamptz not null default now() + interval '7 days'  -- deferral horizon
);
create index if not exists watch_events_live_idx on watch_events (expires_at);
alter table watch_events enable row level security;   -- service-role only (no policy)

-- ============================================================
-- Per-desk deliveries (what a desk actually sees).
-- ============================================================
create table if not exists proactive_updates (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  desk_id       uuid not null references desks(id),
  watch_event_id bigint references watch_events(id),
  topic         text not null,
  event_key     text not null,
  title         text not null,
  body          text not null,             -- deterministic template output, never LLM prose
  severity      smallint not null,         -- 1 info / 2 notable / 3 urgent (single-source caps at 2)
  corroboration jsonb not null,
  relevance     numeric(4,3) not null,
  impact        jsonb,                     -- {method, delta_usd_per_mt, basis, assumed[]} | null = qualitative
  source_refs   jsonb not null,
  created_at    timestamptz not null default now(),
  read_at       timestamptz,
  -- A desk is never told the same event twice. Plain unique + explicit 23505
  -- in code (invariant #7 — no ON CONFLICT against a partial index).
  unique (desk_id, event_key)
);
create index if not exists proactive_updates_feed_idx on proactive_updates (desk_id, created_at desc);
create index if not exists proactive_updates_throttle_idx on proactive_updates (desk_id, topic, created_at desc);

alter table proactive_updates enable row level security;
drop policy if exists tenant_select on proactive_updates;
create policy tenant_select on proactive_updates for select using (tenant_id = current_tenant_id());
-- Users may mark rows read. RLS scopes ROWS but cannot scope COLUMNS, so the
-- column grant is what actually confines a tenant JWT to read_at — without it,
-- authenticated holds table-wide UPDATE and could rewrite severity/impact/body
-- on its own rows. (Same mechanism 0010 uses for audit_log/chat_messages.)
drop policy if exists tenant_mark_read on proactive_updates;
create policy tenant_mark_read on proactive_updates for update
  using (tenant_id = current_tenant_id())
  with check (tenant_id = current_tenant_id());
revoke update on proactive_updates from anon, authenticated;
grant update (read_at) on proactive_updates to authenticated;

-- ============================================================
-- Per-desk × topic preferences (the one-tap mute + throttle knobs).
-- ============================================================
create table if not exists watch_prefs (
  tenant_id      uuid not null references tenants(id),
  desk_id        uuid not null references desks(id),
  topic          text not null,             -- one row per topic; '*' = desk-wide default
  muted          boolean not null default false,
  cooldown_hours numeric(5,1) not null default 6,
  daily_cap      integer not null default 10,
  quiet_from     smallint,                  -- desk-local hour 0-23 (null = no quiet hours)
  quiet_to       smallint,
  tz             text not null default 'UTC',
  updated_at     timestamptz not null default now(),
  primary key (desk_id, topic)
);
alter table watch_prefs enable row level security;
-- desk_id must belong to the caller's tenant — WITHOUT the desks subquery a
-- tenant could write a pref row against ANOTHER tenant's desk and mute it
-- (the watcher reads prefs by desk_id). tenant_id alone is not enough.
drop policy if exists tenant_all on watch_prefs;
create policy tenant_all on watch_prefs
  using (desk_id in (select id from desks where tenant_id = current_tenant_id()))
  with check (
    tenant_id = current_tenant_id()
    and desk_id in (select id from desks where tenant_id = current_tenant_id())
  );

-- ============================================================
-- Worker progress: one cursor per source table. Service-role only.
-- ============================================================
create table if not exists watch_cursors (
  source     text primary key,              -- route_risk_events | port_context | market_index_snapshots
  cursor_id  bigint not null default 0,
  updated_at timestamptz not null default now()
);
alter table watch_cursors enable row level security;
