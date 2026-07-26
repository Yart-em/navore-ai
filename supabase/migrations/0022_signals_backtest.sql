-- 0022: signals backtest (SOW F7 honesty).
-- Every prediction the signals engine makes is stored with its error band;
-- realized fixtures evaluate hits, and the hit rate per model version is
-- COMPUTED — the "68% hit rate last quarter" claim is data, not marketing.

create table if not exists signals_predictions (
  id                   uuid primary key default gen_random_uuid(),
  market_cell_id       bigint references market_cells(id),
  signal               text not null,            -- cell_rate | bunker | tce_drift
  predicted_level      numeric,                  -- predicted cell level, $/mt
  predicted_delta_usd_mt numeric,
  error_band_usd_mt    numeric,
  predicted_at         timestamptz not null default now(),
  model_version        text not null,
  realized_level       numeric,
  hit                  boolean,
  evaluated_at         timestamptz
);
create index if not exists signals_predictions_open_idx
  on signals_predictions (market_cell_id, evaluated_at) where evaluated_at is null;
alter table signals_predictions enable row level security;  -- service-role only

-- 0023: flip conditions (SOW F7: registered with the proactive watcher).
create table if not exists flip_conditions (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  desk_id     uuid references desks(id),
  kind        text not null,                -- ratio_cross | threshold_cross
  params      jsonb not null,               -- {metric, op, value, note}
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  fired_at    timestamptz
);
create index if not exists flip_conditions_active_idx on flip_conditions (tenant_id) where active;
alter table flip_conditions enable row level security;
drop policy if exists tenant_isolation on flip_conditions;
create policy tenant_isolation on flip_conditions using (tenant_id = current_tenant_id());
