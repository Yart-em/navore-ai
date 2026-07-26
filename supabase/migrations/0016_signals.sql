-- 0016: signals engine state (SOW F7).
-- signals_models: the monthly partial-pool fit per market cell — level, sigma,
-- evidence count, basis (cell | basin | none) and provenance. The fit worker
-- is the only writer; readers (copilot, watcher impact) never fit on the fly.
-- signals_feeds: dated snapshots of the feeds that drive decomposition
-- (cell trend, insurance premium trend, cargo-vs-tonnage ratio), so a stance
-- can say "as of <date>" instead of pretending to know the present.

create table if not exists signals_models (
  market_cell_id   bigint primary key references market_cells(id),
  level_usd_mt     numeric,
  sigma            numeric,
  n_fixtures       integer not null default 0,
  n_quotes         integer not null default 0,
  basis            text not null,               -- cell | basin | none
  note             text,
  fitted_at        timestamptz not null default now(),
  engine_version   text not null
);
alter table signals_models enable row level security;  -- service-role only

create table if not exists signals_feeds (
  id          bigint generated always as identity primary key,
  feed        text not null,                  -- cell_trend | insurance_trend | cargo_tonnage_ratio
  scope       text not null,                  -- market_cell_id | jwc zone | 'global'
  payload     jsonb not null,
  as_of       date not null,
  created_at  timestamptz not null default now(),
  unique (feed, scope, as_of)
);
alter table signals_feeds enable row level security;  -- service-role only
