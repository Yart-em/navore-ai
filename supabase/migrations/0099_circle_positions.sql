-- 0099 — X42.34-S1 / X44.5: the circle read, deduped IN SQL.
--
-- The paged read fixed the truncation (112 → 1,770 hulls found) but shipped
-- 20,740 rows across 21 round-trips to do it, and that pushed the lane past
-- the 300 s platform ceiling: the 2026-08-09 14:20 run claimed its intent and
-- wrote NO matching_run row at all — the same silent-timeout signature that
-- killed resolve/anonymize for two days.
--
-- Only the LATEST fix per hull is ever used. Doing the distinct-on in
-- Postgres turns 20,740 rows into ~1,800 and one round-trip into one call.
create or replace function circle_positions(
  p_since timestamptz,
  p_lat_min double precision, p_lat_max double precision,
  p_lon_min double precision, p_lon_max double precision,
  p_limit int default 20000
)
returns table (
  imo bigint, lat double precision, lon double precision,
  draught_m numeric, destination_text text, observed_at timestamptz
)
language sql
stable
security invoker
set search_path = public
as $$
  select distinct on (vp.imo)
         vp.imo, vp.lat, vp.lon, vp.draught_m, vp.destination_text, vp.observed_at
  from vessel_positions vp
  where vp.observed_at >= p_since
    and vp.imo is not null
    and vp.lat between p_lat_min and p_lat_max
    and vp.lon between p_lon_min and p_lon_max
  order by vp.imo, vp.observed_at desc
  limit greatest(p_limit, 0);
$$;
comment on function circle_positions is 'X44.5: latest fix per hull inside a bounding box since a cutoff. The lane keeps the exact great-circle test in memory — the box is only a superset — but the dedup and the row reduction happen here, where they are cheap.';

notify pgrst, 'reload schema';
