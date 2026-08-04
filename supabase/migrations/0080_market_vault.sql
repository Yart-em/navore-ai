-- 0080: X41 — the market-report vault: the coordinate doctrine.
--
-- A freight rate is a POINT IN COORDINATE SPACE — source type, segment,
-- route, load basin, parcel band, cargo, war-risk regime, unit, contract
-- form, effective week — and a market report is prose that flattens those
-- coordinates. Every stored number carries its full coordinate set, or the
-- ingest manufactures contradictions with reality (BSI 11TC used as an
-- Arabian-Sea clinker reservation; Armada's UA ex-Danube read as the desk's
-- Danube–Egypt reality).

create table if not exists market_benchmarks (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id),
  source            text not null,              -- Armada | The Freight | desk_whatsapp | …
  source_type       text not null,              -- index | assessed_range | reported_fixture | period_fixture | own_negotiation | own_fixture | refusal | derived_estimate | sentiment
  -- the week COVERED, never the receipt date (wk31 = 27 Jul–2 Aug)
  effective_from    date not null,
  effective_to      date not null,
  unit              text not null,              -- $/mt | $/day | $/ldt | points — never converted implicitly
  value_lo          numeric,                    -- ranges stay lo/hi, never midpointed at ingestion.
  value_hi          numeric,                    -- NULL when the rate is text-grade ('very high 90ies') —
                                                -- a sentiment row with a verbatim quote, NEVER invented precision (X41.2)
  segment           text not null default 'unspecified',      -- dwt band (52–63.5k, 5–7k, …)
  basis_vessel      text,                                     -- basis vessel where stated
  load_basin        text not null default 'unspecified',      -- ua_danube ≠ ua_seaports ≠ cvb ≠ arabian_sea
  discharge_basin   text not null default 'unspecified',
  parcel_band       text not null default 'unspecified',
  cargo             text not null default 'unspecified',
  war_risk_regime   text not null default 'unspecified',
  quote_verbatim    text not null,              -- the source cell the number came from (the substring check keys on it)
  scope_note        text,                       -- the author's own scope limit ("charterers searching THROUGH Danube…") — data, never discarded
  provenance        jsonb not null default '{}',-- {message_id, received_at, extractor, model_id}
  decay_class       text not null default 'generic', -- war_zone_coaster | index | recycling_ldt | generic (X41.7)
  derived           jsonb,                      -- derived_estimate rows ONLY: {method, inputs} — a triangulation can never masquerade as an observation
  state             text not null default 'active', -- active | quarantined (X41.4: a genuine same-coordinate divergence quarantines, never averages)
  quarantine_reason text,
  created_at      timestamptz not null default now()
);
comment on table market_benchmarks is 'X41.1: a benchmark is a row with MANDATORY coordinates, never a scalar. A missing coordinate is unspecified — it narrows permitted use and is never guessed. Competition happens ONLY at matching coordinates (X41.3).';
create index if not exists market_benchmarks_coords_idx on market_benchmarks (tenant_id, load_basin, discharge_basin, segment, unit, effective_to desc);
create index if not exists market_benchmarks_window_idx on market_benchmarks (tenant_id, effective_to desc);

-- X41.4: a dated spread relation derived from a coordinate split — the
-- spread is itself market data (danube_premium_over_cvb ≈ ×2.2 as of wk31)
create table if not exists market_spread_relations (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  kind          text not null,                -- danube_premium_over_cvb | …
  ratio         numeric not null,
  as_of         date not null,                -- the window the split was computed at
  evidence      jsonb not null default '{}',  -- {row_ids, note}
  created_at    timestamptz not null default now(),
  unique (tenant_id, kind, as_of)
);
comment on table market_spread_relations is 'X41.4: two markets, not a contradiction — a dated spread relation derived when a divergence turned out to be a hidden coordinate mismatch.';

alter table market_benchmarks enable row level security;
alter table market_spread_relations enable row level security;
drop policy if exists tenant_read on market_benchmarks;
create policy tenant_read on market_benchmarks for select using (tenant_id = current_tenant_id());
drop policy if exists tenant_read on market_spread_relations;
create policy tenant_read on market_spread_relations for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on market_benchmarks from anon, authenticated;
revoke insert, update, delete on market_spread_relations from anon, authenticated;

notify pgrst, 'reload schema';
