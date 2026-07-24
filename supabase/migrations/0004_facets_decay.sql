-- 0004: Zone 3 read core — corroborated facets, adaptive decay, open-tonnage view
-- evidence_facets: the corroborated read model (one row per subject per fact type)
-- decay: implemented ONCE as SQL functions, shared by views and workers (SOW §4 rule)

create table evidence_facets (
  id                  bigint generated always as identity primary key,
  tenant_id           uuid not null references tenants(id),
  fact_type           text not null,
  subject_key         text not null,            -- 'imo:1234567' or 'name:<normalized>'
  imo                 bigint references vessels(imo),
  market_cell_id      bigint references market_cells(id),
  combined_confidence numeric(4,3),             -- noisy-OR over logical sources
  n_logical_sources   integer,                  -- AFTER common-root dedup
  n_evidence          integer,                  -- raw rows (for transparency)
  window_from         timestamptz,
  window_to           timestamptz,
  computed_at         timestamptz not null default now(),
  unique (tenant_id, fact_type, subject_key)
);
alter table evidence_facets enable row level security;
create policy tenant_isolation on evidence_facets using (tenant_id = current_tenant_id());

-- Adaptive decay (SOW §4.1): score = confidence × e^(−λ·age), λ from half-life
create or replace function decayed_score(conf numeric, half_life_hours numeric, age interval)
returns numeric language sql immutable as $$
  select case
    when conf is null or half_life_hours is null or half_life_hours <= 0 then null
    else conf * exp(-ln(2) * extract(epoch from age) / 3600.0 / half_life_hours)
  end;
$$;

-- effective_half_life(cell) = base / (1 + Σ severity of active route_risk_events)
create or replace function effective_half_life_hours(p_market_cell_id bigint)
returns numeric language sql stable as $$
  select mc.base_half_life_hours / (
    1 + coalesce(sum(rre.severity) filter (
      where rre.effective_at <= now()
        and (rre.expires_at is null or rre.expires_at > now())
    ), 0)
  )
  from market_cells mc
  left join route_risk_events rre on rre.route_id = mc.route_id
  where mc.id = p_market_cell_id
  group by mc.base_half_life_hours;
$$;

-- Open-tonnage board read model: corroborated, decay-scored, provenance-visible.
-- Shows n_logical_sources (post-dedup) — never a bare number (SOW principle 1).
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
  and f.window_to > now() - interval '5 days';
