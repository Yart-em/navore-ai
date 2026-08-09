-- 0100 — vendor sea-route cache (Datalastic /api/ext/route). Port-pair
-- distances never change: rows never expire, a pair is bought once, ever.
-- Applied via MCP 2026-08-09.
create table if not exists sea_route_cache (
  route_key text primary key,
  from_lat double precision not null,
  from_lon double precision not null,
  to_lat double precision not null,
  to_lon double precision not null,
  distance_nm numeric not null,
  distance_km numeric,
  waypoints jsonb,
  source text not null default 'datalastic',
  created_at timestamptz not null default now()
);
comment on table sea_route_cache is 'Vendor-routed sea distances (Datalastic /api/ext/route). Port-pair distances never change, so rows never expire — after warmup a lane run makes near-zero route calls. route_key = coords rounded to 2 decimals, both directions written on one fetch.';
