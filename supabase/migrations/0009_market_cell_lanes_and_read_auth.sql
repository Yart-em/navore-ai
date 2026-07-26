-- 0009: market_cell LANE dimension (App A #3) + read-view RLS hardening (SOW §6).
--
-- TERMINOLOGY: "route" in this migration = a TRADE LANE (load basin → discharge
-- basin, e.g. USG → Continent). It is NOT a sea path — nothing here touches the
-- navore-routing engine; base_distance_nm stays NULL because distances come
-- from routing v1 at estimate time, never from a reference row.

-- ============================================================
-- D. Read-API auth: the cockpit view must run as the CALLER.
-- A plain view executes with its owner's privileges, so an RLS-scoped
-- JWT client would still read every tenant's facets THROUGH the view.
-- security_invoker (PG15+) makes the caller's RLS apply inside it.
-- ============================================================
alter view open_tonnage_current set (security_invoker = true);

-- ============================================================
-- E0. Uniqueness the seed (and the resolver) ASSUME but 0001 never declared.
-- Without these, any non-seed insert path can create duplicate regions/lanes,
-- and E3 would then seed duplicate class×lane cells. The `where not exists`
-- guards below only protect the seed itself — these make it a real invariant.
-- ============================================================
create unique index if not exists regions_name_uidx on regions (name);
create unique index if not exists routes_lane_uidx on routes (load_region_id, disch_region_id);

-- ============================================================
-- E1. Beachhead basins (regions). Idempotent by name.
-- ============================================================
insert into regions (name)
select v.n from (values
  ('ECSA'),('USG'),('USEC'),('NCSA'),('Continent'),('Baltic'),('Med'),
  ('Black Sea'),('West Africa'),('South Africa'),('MEG'),('WCI'),('ECI'),
  ('SE Asia'),('Far East'),('Australia'),('NoPac')
) as v(n)
where not exists (select 1 from regions r where r.name = v.n);

-- ============================================================
-- E2. Beachhead lanes for supra/ultra/panamax. Grain choice: the lanes the
-- SOW beachhead desks actually quote; anything unmapped falls back to the
-- class-only cell (0006 seed), so coverage can grow without code changes.
-- ============================================================
insert into routes (load_region_id, disch_region_id)
select l.id, d.id
from (values
  ('ECSA','Continent'),('ECSA','Med'),('ECSA','Far East'),('ECSA','MEG'),('ECSA','WCI'),
  ('USG','Continent'),('USG','Med'),('USG','Far East'),
  ('USEC','Continent'),('NCSA','Continent'),
  ('Black Sea','Med'),('Black Sea','Far East'),('Black Sea','MEG'),('Black Sea','WCI'),
  ('Baltic','Continent'),('Baltic','Med'),('Continent','Med'),('Continent','West Africa'),
  ('West Africa','Far East'),('South Africa','Far East'),('South Africa','WCI'),
  ('MEG','WCI'),('MEG','ECI'),('SE Asia','Far East'),
  ('Australia','Far East'),('Australia','SE Asia'),('NoPac','Far East')
) as lane(l_name, d_name)
join regions l on l.name = lane.l_name
join regions d on d.name = lane.d_name
where not exists (
  select 1 from routes x
  where x.load_region_id = l.id and x.disch_region_id = d.id
);

-- ============================================================
-- E3. Cells: class × lane. Black Sea loading keeps a 48h BASE half-life —
-- a war-risk basin decays fast even before route_risk_events shrink it
-- further (adaptive decay multiplies on top, 0004).
-- ============================================================
insert into market_cells (vessel_class, route_id, base_half_life_hours)
select c.cls, rt.id,
       case when lr.name = 'Black Sea' then 48 else 96 end
from (values ('supramax'),('ultramax'),('panamax')) as c(cls)
cross join routes rt
join regions lr on lr.id = rt.load_region_id
on conflict (vessel_class, route_id) do nothing;

-- ============================================================
-- E4. Resolver lookup: one fetch per batch, names not ids. Read by the
-- service-role worker only; security_invoker for consistency so a future
-- authenticated reader gets reference-plane RLS (read_all) semantics.
-- ============================================================
create or replace view market_cell_lanes as
select mc.id   as market_cell_id,
       mc.vessel_class,
       lr.name as load_region,
       dr.name as disch_region
from market_cells mc
join routes  rt on rt.id = mc.route_id
join regions lr on lr.id = rt.load_region_id
join regions dr on dr.id = rt.disch_region_id;
alter view market_cell_lanes set (security_invoker = true);
