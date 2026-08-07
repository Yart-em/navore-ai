-- 0090 — X42.27(c): coordinates ON the order row. The reachability circle
-- (X42.20a) gets its CENTRE for any port on earth — the gazetteer (0089's
-- sibling load: the full UNECE seaport set) supplies geo at registration,
-- with the routing artifact's 178 as the curated fallback. In-radius then
-- reads as one haversine against row coords; the routing graph stays for
-- the shortlist's precise ballast legs.

alter table cargo_orders add column if not exists load_lat double precision;
alter table cargo_orders add column if not exists load_lon double precision;
alter table cargo_orders add column if not exists disch_lat double precision;
alter table cargo_orders add column if not exists disch_lon double precision;

comment on column cargo_orders.load_lat is 'X42.27(c): the load port coordinates — gazetteer (UNECE seaports) first, routing artifact fallback; written at registration, recomputed when load_port changes.';
comment on column cargo_orders.disch_lat is 'X42.27(c): the discharge coordinates, same source order.';

notify pgrst, 'reload schema';
