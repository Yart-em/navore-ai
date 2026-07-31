-- 0074: the vessel_positions reconciliation (X36.0's drift verdict).
--
-- THE DRIFT: 0001 created vessel_positions as (imo, ts, geo, nav_status,
-- draught_m, speed_kn, destination, source) PARTITIONED BY ts. 0018 then
-- "created" it again with (imo pk, lat, lon, course_deg, status,
-- observed_at, source) — a no-op against the existing table, so the columns
-- the whole lane writes and reads (lat/lon/course_deg/status/observed_at)
-- never existed. Every writer's upsert errored on the missing columns and
-- every upsert's missing conflict target; the live table sat at 0 rows.
--
-- THE DECISION (assigned by the SOW): the code's shape is the intent — 0018,
-- 0054, 0056, and every reader/writer agree on it — so the DATABASE moves to
-- meet the code, not the other way around. Additive, idempotent, and the
-- 0001 columns stay populated (geo/ts are written alongside, so either view
-- of the table keeps working).
--
-- Upsert semantics: one row per (imo, ts) — a re-delivered fix dedups, a new
-- fix appends, readers take latest by observed_at as they already do.

alter table vessel_positions add column if not exists lat numeric(7,4);
alter table vessel_positions add column if not exists lon numeric(8,4);
alter table vessel_positions add column if not exists course_deg numeric(5,1);
alter table vessel_positions add column if not exists status text;
alter table vessel_positions add column if not exists observed_at timestamptz;

comment on column vessel_positions.observed_at is 'The FIX time (X31.1) — mirrors ts for the code-shaped readers; both are written, never diverge by design.';
comment on column vessel_positions.status is 'Normalized underway | anchored | moored (0018''s vocabulary); nav_status keeps the feed''s raw string.';

-- backfill the code-shaped columns from the 0001 ones (geo[0]=lon, geo[1]=lat)
update vessel_positions set observed_at = ts where observed_at is null;
update vessel_positions set lon = geo[0] where lon is null and geo is not null;
update vessel_positions set lat = geo[1] where lat is null and geo is not null;

-- the upsert conflict target: one row per (imo, ts). NOT unique on imo alone —
-- the partitioned parent rejects any unique index that omits the partition key.
create unique index if not exists vessel_positions_imo_ts_uidx on vessel_positions (imo, ts);

-- the code's read pattern: latest fix per vessel
create index if not exists vessel_positions_imo_observed_idx on vessel_positions (imo, observed_at desc);

notify pgrst, 'reload schema';
