-- 0104 — X44.7: PERSISTENT BASIN FLEETS — the book of the usual suspects.
-- The sweep discovers PRESENCE; the book supplies IDENTITY and HISTORY:
-- per basin, every hull observed there, statics resolved once on first
-- appearance, membership maintained from the position write paths (no cron).
-- "Does she trade the Danube" = is she in the book.

create table if not exists basin_fleets (
  basin_key    text not null,            -- the sweep_geometry circle's key
  imo          bigint not null,
  first_seen   timestamptz not null,
  last_seen    timestamptz not null,
  sightings    int not null default 1,   -- observations, deduped per sweep day
  statics_state text not null default 'unknown',  -- unknown | sized | vendor_miss
  note         text,
  primary key (basin_key, imo)
);

comment on table basin_fleets is 'X44.7: the persistent basin fleets — every hull observed inside a watched circle, first/last seen + sighting count. Membership is maintained from the position write paths (sweep, rolling feed); newcomers diff against the book for one-time statics; the seat reads it via basin_fleet_read.';

alter table basin_fleets enable row level security;
drop policy if exists read_all on basin_fleets;
create policy read_all on basin_fleets for select using (auth.role() = 'authenticated');
-- the ratchet: writes go through the service-role workers only
revoke insert, update, delete on basin_fleets from anon, authenticated;

create index if not exists basin_fleets_imo on basin_fleets (imo);
