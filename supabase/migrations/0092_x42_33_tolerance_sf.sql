-- 0092 — X42.33(a/m): the tolerance producer's columns + the SF doctrine table.
--
-- (a) cargo_orders.option_direction: the column was NEVER written because it
--     never existed — the lane regex-parsed terms as the only reader. Column
--     now; terms stay the verbatim source.
-- (m)(i) commodity_sf: the stowage-factor ladder's commodity-average rung is
--     doctrine-store data (X21.6), desk-editable, never hardcoded in the band.
-- (m)(iii) vessels.grain_cubic_m3: a hull's real grain capacity, harvested
--     from circulars ("G CAPA 42630") or statics-on-sight — refines her row.

alter table cargo_orders add column if not exists option_direction text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'cargo_orders_option_direction_check') then
    alter table cargo_orders add constraint cargo_orders_option_direction_check
      check (option_direction in ('owners', 'charterers'));
  end if;
end $$;

create table if not exists commodity_sf (
  commodity   text primary key,              -- normalized lowercase cargo name
  sf_cft      numeric not null check (sf_cft > 0),  -- the working assumption, wog
  sf_cft_min  numeric,
  sf_cft_max  numeric,
  note        text,
  provenance  text not null default 'X42.33(m) seed',
  updated_at  timestamptz not null default now()
);

comment on table commodity_sf is 'X42.33(m)(i): commodity-average stowage factors (cft/mt), the SF ladder''s middle rung — a stated SF on the order wins verbatim; this table applies with the assumption NAMED; absent both, the regime stays unconfirmed. Desk-editable doctrine, never hardcoded.';

alter table commodity_sf enable row level security;
drop policy if exists read_all on commodity_sf;
create policy read_all on commodity_sf for select using (auth.role() = 'authenticated');

insert into commodity_sf (commodity, sf_cft, sf_cft_min, sf_cft_max, note) values
  ('wheat',      47, 45, 49, 'wog — the desk''s modal grain'),
  ('barley',     50, 48, 53, null),
  ('corn',       48, 46, 50, null),
  ('maize',      48, 46, 50, 'alias of corn'),
  ('soybeans',   46, 44, 48, null),
  ('soya',       46, 44, 48, 'alias of soybeans'),
  ('rice',       50, 48, 52, null),
  ('sugar',      40, 38, 42, null),
  ('rapeseed',   56, 54, 58, null),
  ('fertilizers',41, 35, 48, 'bulk grades vary widely — wog mid'),
  ('urea',       44, 40, 48, null),
  ('clinker',    26, 24, 28, 'heavy — deadweight regime in practice'),
  ('cement',     28, 26, 30, 'heavy — deadweight regime in practice'),
  ('coal',       43, 40, 46, 'borderline heavy')
on conflict (commodity) do nothing;

alter table vessels add column if not exists grain_cubic_m3 numeric;
comment on column vessels.grain_cubic_m3 is 'X42.33(m)(iii): the hull''s real grain capacity in m³ — harvested from circulars (extraction''s grain_cubic fields, cft normalized at the door) or statics-on-sight. Refines her candidate row''s intake; never a gate without the arithmetic shown.';
