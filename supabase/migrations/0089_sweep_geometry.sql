-- 0089 — X42.20 (closing the X14.1a/cone implementation gap).
--
-- The sweep-geometry DOCTRINE table: the ais-sweep worker reads geometry
-- rows and nothing else — WATCHED_BASINS' six hardcoded boxes die in code
-- and their COVERAGE re-enters here as seeded chokepoint/port circles with
-- provenance 'migrated-from-WATCHED_BASINS', plus the Atlantic-Morocco
-- circle the Jorf Lasfar incident paid for (med-short-sea's lonMin=-6 had
-- no AIS eyes at -8.6°). Hex tiling demotes to the covering mechanism, never
-- the driver. cargo_orders gains the reachability radius (X42.20a): a cargo
-- order OWNS its NM circle — written at register, recomputed on date change.

create table if not exists sweep_geometry (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('chokepoint', 'port_circle', 'anchorage')),
  key         text not null unique,
  label       text not null,
  lat         double precision not null,
  lon         double precision not null,
  radius_nm   double precision not null check (radius_nm > 0 and radius_nm <= 500),
  enabled     boolean not null default true,
  priority    int not null default 100,   -- ask-led ranking: lower sweeps first
  last_swept_at timestamptz,              -- the standing sweep stamps it; an order-commissioned sweep skips tiles a FRESH standing sweep already covered (X42.20b)
  provenance  text not null,
  created_at  timestamptz not null default now()
);

comment on table sweep_geometry is 'X14.1a/X42.20: the sweep-geometry doctrine — chokepoint/port/anchorage circles the ais-sweep worker reads as its ONLY source (the WATCHED_BASINS constant died here). A circle is tiled by the anchorTiles machinery into ≤50 nm Datalastic inradius calls; hex tiling is the mechanism, never the driver.';

alter table sweep_geometry enable row level security;
drop policy if exists read_all on sweep_geometry;
create policy read_all on sweep_geometry for select using (auth.role() = 'authenticated');

-- X42.20(a): the order's reachability radius — from laycan_to, load port and
-- class service speed; the inputs that produced it (a date/port change
-- re-computes); and the commissioned-sweep log (X42.20b: register + T-5/T-2
-- re-sweeps, each entry {at, kind, tiles, discovered, run_id?}).
alter table cargo_orders add column if not exists reach_radius_nm numeric;
alter table cargo_orders add column if not exists reach_inputs jsonb;
alter table cargo_orders add column if not exists sweep_log jsonb not null default '[]'::jsonb;

comment on column cargo_orders.reach_radius_nm is 'X42.20(a): the NM circle an order owns — max ballast days (laycan_to minus ops buffer) × class service speed, ocean-capped. Written at register, recomputed when reach_inputs no longer match.';
comment on column cargo_orders.sweep_log is 'X42.20(b): the commissioned-sweep ledger — register + T-5/T-2 re-sweeps with tiles and discovered counts; the daily ais-sweep cron reads it to fire due re-sweeps once.';

-- ── the coverage seeds: the six basins' ground as circles (nothing lost),
--    plus Atlantic Morocco (the lonMin=-6 lesson) ──
insert into sweep_geometry (kind, key, label, lat, lon, radius_nm, priority, provenance) values
  ('chokepoint', 'bosphorus',        'Bosphorus / Istanbul strait',        41.10,  29.10,  60, 10, 'migrated-from-WATCHED_BASINS'),
  ('port_circle','sulina-danube',    'Sulina / Danube mouth',              45.20,  29.70,  80, 10, 'migrated-from-WATCHED_BASINS'),
  ('port_circle','constanta',        'Constanța roads',                    44.20,  28.70,  80, 20, 'migrated-from-WATCHED_BASINS'),
  ('port_circle','odessa-chornomorsk','Odessa / Chornomorsk',              46.40,  30.90,  80, 20, 'migrated-from-WATCHED_BASINS'),
  ('port_circle','novorossiysk',     'Novorossiysk / Taman',               44.70,  37.80,  80, 30, 'migrated-from-WATCHED_BASINS'),
  ('chokepoint', 'kerch-azov',       'Kerch strait / Azov',                45.40,  36.70,  80, 30, 'migrated-from-WATCHED_BASINS'),
  ('port_circle','marmara',          'Sea of Marmara',                     40.90,  28.50,  70, 20, 'migrated-from-WATCHED_BASINS'),
  ('port_circle','caspian-gateway',  'Baku approaches / Caspian gateway',  40.30,  49.90,  90, 40, 'migrated-from-WATCHED_BASINS'),
  ('chokepoint', 'gibraltar',        'Gibraltar strait',                   35.95,  -5.60,  60, 10, 'migrated-from-WATCHED_BASINS'),
  ('chokepoint', 'port-said',        'Port Said / Suez north',             31.30,  32.30,  60, 20, 'migrated-from-WATCHED_BASINS'),
  ('chokepoint', 'suez-south',       'Suez / Gulf of Suez',                29.90,  32.60,  60, 20, 'migrated-from-WATCHED_BASINS'),
  ('port_circle','piraeus-aegean',   'Piraeus / Aegean',                   37.90,  23.60,  80, 30, 'migrated-from-WATCHED_BASINS'),
  ('port_circle','oran-algiers',     'Oran / Algiers (west-med short-sea)',36.30,   1.50,  90, 30, 'migrated-from-WATCHED_BASINS'),
  ('port_circle','tunis-sicily',     'Tunis / Sicily channel',             37.30,  11.00,  70, 30, 'migrated-from-WATCHED_BASINS'),
  -- X42.20(c): Atlantic Morocco — the Jorf Lasfar fertilizer order matched
  -- against a pool with ZERO AIS eyes at its load port. Never again.
  ('port_circle','atlantic-morocco', 'Casablanca / Jorf Lasfar (Atlantic Morocco)', 33.40, -8.40, 120, 10, 'seeded-x42.20-atlantic-morocco'),
  ('port_circle','dakar-approaches', 'Dakar approaches (West Africa gateway)', 14.40, -17.60, 90, 50, 'seeded-x42.20-atlantic-morocco')
on conflict (key) do nothing;

notify pgrst, 'reload schema';
