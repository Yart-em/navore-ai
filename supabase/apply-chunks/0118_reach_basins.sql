-- 0118 — X49.2: capture becomes a basin-budget isochrone, not radial traces
-- (TIRYANDAFIL, 2026-08-13).
--
-- The order's capture circle (reach_radius_nm, 0089) is one great-circle
-- radius from the load port: it under-reaches through chokepoints (a 10-day
-- Tuapse window must sweep through Suez into the northern Red Sea — a
-- northbound hull off Jeddah makes the cancelling; a radial circle from
-- Tuapse never buys there) and over-sweeps behind land barriers. The
-- replacement is a shortest-path DISTANCE FIELD over the chokepoint graph
-- (lib/ais/isochrone.ts): Dijkstra from the POL with budget
-- D = class_speed × (cancelling − now − load_slack), each chokepoint
-- charging its X49.1 TIME TOLL as distance (dwell × speed), and ONE sweep
-- circle per basin whose remaining budget is positive:
-- radius = min(remaining × 1.1, basin extent). The graph's legs are bought
-- ONCE via the permanent sea_route_cache on the registration/commission
-- path (which MAY spend vendor — X44.13b binds price, never this).
--
-- reach_radius_nm STAYS, still written by ensureReachRadius: it is the
-- named radial fallback for a dark vendor and the only circle a pre-0118
-- order carries.

alter table cargo_orders add column if not exists reach_basins jsonb;

comment on column cargo_orders.reach_basins is 'X49.2: the basin-budget isochrone sweep set (null = the legacy reach_radius_nm radial circle, the named fallback). Doc: {version:1, source:"isochrone", complete, computed_at, pol:{lat,lon,label}, cancelling, budget_nm (class_speed × (cancelling − now − load_slack 2d), the reach_radius arithmetic), speed_kn, load_slack_days, legs:{bought,cache,failed}, inputs:{laycan_to,load_port,vessel_class} (a mismatch recomputes), notes}. Per-basin entry carries the node/budget/toll provenance: {basin, label, center:{lat,lon}, radius_nm = min(remaining_budget_nm × 1.1, extent_nm), remaining_budget_nm = budget_nm − dist_nm − toll_nm, dist_nm (sea-nm along the cheapest path), toll_nm (the via chokepoints'' X49.1 dwell × speed, each once per path), via:[chokepoint keys in order], extent_nm}. Consumers sweep the set ONLY when complete:true — a budget-cut partial field under-sweeps, and under-capture is the unsound direction.';

notify pgrst, 'reload schema';
