-- 0085: X42 — declared-position validity (X42.3/X42.4) + fresh-order dedup (X42.6/X42.8).
--
-- X42.3/X42.4: a declared open/ETA is a position claim for its WINDOW; it
-- expires 3 days after the window's last date. The resolver computes
-- valid_until = max(laycan_to, eta_date) + 3d from member fact payloads;
-- facets with no parseable end date keep NULL and decay per the volatility
-- classes (the decayed_score path). Enforcement lives in the READ path —
-- both current views gate on it, so no lane can forget (X42.8).
--
-- X42.5: actionable facts come from ≤10-day messages — the views' old
-- 5-day recency constant becomes the X42.5 10-day rule.
--
-- X42.6/X42.8 fresh orders: cargo_order evidence materializes into
-- cargo_orders 'heard' rows inside graph-update, deduped newest-wins on
-- (kind, cargo, load, disch, account) — the key rides terms->>'dedup_key',
-- and this index makes the dedup structural (jsonb ->> is immutable).

alter table evidence_facets add column if not exists valid_until timestamptz;
comment on column evidence_facets.valid_until is 'X42.3/X42.4: max declared window end (laycan_to/eta_date) among member facts + 3 days. NULL = no parseable end date — decay per volatility classes instead of expiring.';

create or replace view open_tonnage_current as
select
  f.tenant_id,
  f.subject_key,
  f.imo,
  v.name as vessel_name,
  v.vessel_class,
  v.dwt,
  f.fact_type,
  f.combined_confidence,
  decayed_score(
    f.combined_confidence,
    coalesce(effective_half_life_hours(f.market_cell_id), 96),
    now() - f.window_to
  ) as current_score,
  f.n_logical_sources,
  f.n_evidence,
  f.window_from,
  f.window_to as last_seen_at
from evidence_facets f
left join vessels v on v.imo = f.imo
where f.fact_type = 'open_tonnage'
  and f.window_to > now() - interval '10 days'              -- X42.5
  and (f.valid_until is null or f.valid_until > now());     -- X42.4
alter view open_tonnage_current set (security_invoker = true);

create or replace view open_cargo_current as
select f.tenant_id, f.subject_key, f.fact_type, f.combined_confidence,
       decayed_score(f.combined_confidence,
         coalesce(effective_half_life_hours(f.market_cell_id), 96),
         now() - f.window_to) as current_score,
       f.n_logical_sources, f.n_evidence,
       f.window_from, f.window_to as last_seen_at
from evidence_facets f
where f.fact_type = 'cargo_order'
  and f.window_to > now() - interval '10 days'              -- X42.5
  and (f.valid_until is null or f.valid_until > now());     -- X42.4
alter view open_cargo_current set (security_invoker = true);

create unique index if not exists cargo_orders_heard_dedup
  on cargo_orders (tenant_id, (terms->>'dedup_key'))
  where status = 'heard';

notify pgrst, 'reload schema';
