-- Navore AI — Phase 1 schema: reference plane + private deal plane + shared market plane + eval harness
-- Source of truth: AI-Freight-Broker-Scope-of-Work.md v1.1 §4, Eval-Suite-Design.md v0.2
-- Conventions:
--   * tenant = legal boundary (RLS), desk = visibility boundary
--   * evidence/messages/audit_log/vessel_positions: native declarative partitioning
--     (monthly partitions pre-generated 2026-07..2027-08 + default partition;
--      TimescaleDB unavailable on this Supabase project — native partitioning keeps
--      the same day-one-partitioning promise with zero extension dependency)
--   * corrections never UPDATE; they supersede (supersedes_id)
--   * numbers always {value, unit, currency} in payload jsonb
--   * model_id + extractor_version stamped on every evidence row

create extension if not exists vector;
create extension if not exists pgcrypto;

-- ============================================================
-- 0. Tenancy helpers
-- ============================================================

create table tenants (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  created_at  timestamptz not null default now()
);

create table desks (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  name       text not null,
  created_at timestamptz not null default now()
);

create table users (
  id          uuid primary key,              -- = auth.users.id
  tenant_id   uuid not null references tenants(id),
  desk_id     uuid references desks(id),
  role        text not null default 'member',  -- owner | member | analyst
  created_at  timestamptz not null default now()
);

-- JWT claim helpers (Supabase: claims set via custom access token hook)
create or replace function current_tenant_id() returns uuid
language sql stable as $$
  select nullif(auth.jwt() ->> 'tenant_id', '')::uuid
$$;

create or replace function current_desk_id() returns uuid
language sql stable as $$
  select nullif(auth.jwt() ->> 'desk_id', '')::uuid
$$;

-- ============================================================
-- 1. Reference plane (world facts, shared; read-only for tenants)
-- ============================================================

create table vessels (
  imo                   bigint primary key,
  name                  text not null,
  vessel_class          text,                 -- supramax | ultramax | panamax | ...
  dwt                   integer,
  built_year            smallint,
  geared                boolean,
  crane_spec            text,                 -- "4x30 cr"
  grain_fitted          boolean,
  flag                  text,
  sanctions_status      text not null default 'unknown',  -- clear | flagged | unknown
  sanctions_checked_at  timestamptz,
  updated_at            timestamptz not null default now()
);

create table vessel_aliases (
  id          bigint generated always as identity primary key,
  alias       text not null,
  imo         bigint references vessels(imo),   -- null while unresolved
  confidence  numeric(3,2) not null,            -- <0.9 → human merge queue
  source      text,
  resolved_by uuid references users(id),
  created_at  timestamptz not null default now(),
  unique (alias, imo)
);

create table regions (
  id        bigint generated always as identity primary key,
  name      text not null,
  parent_id bigint references regions(id)       -- hierarchical basins
);

create table ports (
  unlocode     text primary key,              -- e.g. 'BRSSZ'
  name         text not null,
  country      text,
  geo          point,
  region_id    bigint references regions(id),
  max_draft_m  numeric(4,1),
  restrictions jsonb
);

create table routes (
  id              bigint generated always as identity primary key,
  load_region_id  bigint references regions(id),
  disch_region_id bigint references regions(id),
  via             text[],
  base_distance_nm integer
);

create table port_context (
  id              bigint generated always as identity primary key,
  port_unlocode   text not null references ports(unlocode),
  as_of           timestamptz not null,
  war_risk_level  smallint,                     -- 0-3
  congestion_days numeric(4,1),
  wx_season       jsonb,
  da_estimate_usd integer,
  da_source       text,                         -- 'baseline' (purchased) | 'own_paid'
  tz              text,                         -- IANA, e.g. 'Europe/Athens' — laytime math
  unique (port_unlocode, as_of)
);

create table route_risk_events (
  id           bigint generated always as identity primary key,
  route_id     bigint references routes(id),
  event_type   text not null,                 -- war | sanction | canal | weather | variance
  severity     smallint not null,             -- drives adaptive decay denominator
  source       text,
  effective_at timestamptz not null,
  expires_at   timestamptz
);

create table market_cells (
  id                   bigint generated always as identity primary key,
  vessel_class         text not null,
  route_id             bigint references routes(id),
  base_half_life_hours integer not null default 96,
  unique (vessel_class, route_id)
);

create table insurance_context (
  id              bigint generated always as identity primary key,
  jwc_area        text,
  war_risk_ap_pct numeric(6,4),
  quote_date      date,
  source_ref      text,
  hull_value_band text,
  per_transit_usd integer,
  trend_ref       bigint
);

-- AIS telemetry (partitioned; no LLM involved — parsed positions)
create table vessel_positions (
  imo        bigint not null references vessels(imo),
  ts         timestamptz not null,
  geo        point,
  nav_status text,
  draught_m  numeric(4,1),
  speed_kn   numeric(4,1),
  destination text,
  source     text not null                    -- datalastic | aisstream
) partition by range (ts);

-- ============================================================
-- 2. Private deal plane (RLS on tenant_id everywhere)
-- ============================================================

create table companies (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid not null references tenants(id),
  name               text not null,
  role               text,                    -- owner | broker | charterer | trader
  fleet_size         integer,
  sanctions_status   text not null default 'unknown',
  sanctions_checked_at timestamptz
);

create table contacts (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid not null references tenants(id),
  company_id         uuid references companies(id),
  name               text,
  channel_ids        jsonb,                   -- {email: [], wa: [], tg: []}
  sanctions_status   text not null default 'unknown',
  sanctions_checked_at timestamptz,
  source             text,                    -- unipile | crm_import | manual
  confirmed_by_user  boolean not null default false  -- required before first outreach
);

create table messages (
  id              uuid not null default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  channel         text not null,              -- email | whatsapp | telegram
  thread_ref      text,
  contact_id      uuid references contacts(id),
  raw_ref         text,                       -- → R2 object key (verbatim, pre-processing)
  received_at     timestamptz not null,
  direction       text not null,              -- inbound | outbound
  injection_score numeric(4,3),
  triage_labels   jsonb,
  embedding       vector(1536),               -- total recall layer
  is_own_origin   boolean not null default false,  -- echo-chamber guard
  primary key (id, received_at)
) partition by range (received_at);
create index messages_tenant_idx on messages (tenant_id, received_at desc);
create index messages_thread_idx on messages (tenant_id, thread_ref, received_at);

-- Common-root dedup groups (5 brokers forwarding 1 circular = 1 logical source)
create table logical_sources (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  root_message_id uuid,
  signature   text,                           -- subject+window+value hash
  created_at  timestamptz not null default now()
);

create table evidence (
  id                uuid not null default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id),
  fact_type         text not null,            -- open_tonnage | quote | cargo_order | fixture_report | ...
  payload           jsonb not null,           -- {value, unit, currency} always
  imo               bigint references vessels(imo),
  market_cell_id    bigint references market_cells(id),
  port_unlocode     text references ports(unlocode),
  source_message_id uuid,
  observed_at       timestamptz not null,     -- when the fact was true in the world
  extracted_at      timestamptz not null default now(),
  extractor_version text not null,
  model_id          text not null,            -- silent-drift forensics
  base_confidence   numeric(4,3),
  logical_source_id uuid references logical_sources(id),
  is_own_origin     boolean not null default false,
  supersedes_id     uuid,                     -- corrections never UPDATE
  quarantined       boolean not null default false,
  primary key (id, extracted_at)
) partition by range (extracted_at);
create index evidence_lookup_idx on evidence (tenant_id, fact_type, market_cell_id, extracted_at desc);
create index evidence_imo_idx on evidence (tenant_id, imo, extracted_at desc);

create table cargo_orders (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  stem_qty   integer,
  tolerance  numeric(4,3),
  sf         numeric(5,2),
  laycan_from date, laycan_to date,
  load_port  text references ports(unlocode),
  disch_port text references ports(unlocode),
  terms      jsonb,
  status     text not null default 'active'
);

create table negotiations (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  thread_ref     text,
  imo            bigint references vessels(imo),
  cargo_order_id uuid references cargo_orders(id),
  state          text not null,               -- thread state machine
  ladder_events  jsonb
);

create table estimates (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  engine_version text not null,
  inputs         jsonb not null,
  outputs        jsonb not null,
  created_at     timestamptz not null default now()
);

create table fixtures (
  id                   uuid primary key default gen_random_uuid(),
  tenant_id            uuid not null references tenants(id),
  imo                  bigint references vessels(imo),
  rate                 jsonb,                 -- {value, unit, currency}
  terms                jsonb,
  fixed_on             date,
  ladder               jsonb,
  delta_vs_first_idea  jsonb,
  thread_ref           text,
  detection_source     text not null default 'human',   -- human | llm_detected
  detection_confidence numeric(4,3),
  disputed             boolean not null default false,
  audited              boolean not null default false
);

create table corrections (                    -- "this is wrong" taps
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  target_ref    text not null,                -- what was displayed
  field         text,
  old_value     jsonb,
  new_value     jsonb,
  source        text,                         -- ui_tap | dispute | audit
  created_by    uuid references users(id),
  created_at    timestamptz not null default now(),
  eval_case_ref bigint
);

create table client_profiles (                -- derived nightly, never forms
  desk_id           uuid primary key references desks(id),
  tenant_id         uuid not null references tenants(id),
  lanes             jsonb,
  cargoes           text[],
  active_inquiries  jsonb,
  watched_ports     text[],
  watched_cells     bigint[],
  vocabulary        jsonb,
  alert_prefs       jsonb,
  derived_at        timestamptz
);

create table relationship_notes (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  counterparty_id uuid references companies(id),
  reply_median    interval,
  opening_premium numeric(5,2),
  settle_pattern  jsonb,
  reliability     numeric(4,3),
  style_profile   jsonb,
  recomputed_at   timestamptz
);

create table outreach_log (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  counterparty_id uuid references companies(id),
  imo            bigint references vessels(imo),
  cargo_order_id uuid references cargo_orders(id),
  sent_at        timestamptz,
  status         text,                        -- proposed | approved | sent | blocked
  cooldown_until timestamptz,
  approved_by    uuid references users(id)    -- the human gate, recorded
);

create table sof_documents (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  image_ref   text,                           -- → R2
  ocr_reads   jsonb,                          -- two independent model reads
  conflicts   jsonb,
  resolutions jsonb
);

create table laytime_calcs (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  fixture_id uuid references fixtures(id),
  allowed    interval, used interval,
  exceptions jsonb,
  demurrage  jsonb,                           -- {value, unit, currency}
  audit_trail jsonb
);

create table cp_clauses (
  id              bigint generated always as identity primary key,
  tenant_id       uuid references tenants(id),  -- null = library default
  clause_text     text not null,
  our_position    text,
  fallbacks       jsonb,
  dispute_history jsonb
);

-- audit_log: hash-chained; periodic WORM export to R2 object-lock bucket
create table audit_log (
  id          bigint generated always as identity,
  tenant_id   uuid,
  actor       text,                           -- agent | user | system
  tool_call   jsonb,
  prev_hash   bytea,
  hash        bytea,                          -- sha256(prev_hash || tool_call)
  created_at  timestamptz not null default now(),
  primary key (id, created_at)
) partition by range (created_at);

-- ============================================================
-- 3. Shared market plane (cross-tenant; anonymizer is the only writer)
-- ============================================================

create table market_observations (
  id               bigint generated always as identity primary key,
  fact_type        text not null,
  vessel_class     text,
  dwt_bucket       text,
  market_cell_id   bigint references market_cells(id),
  value            numeric, unit text, currency text,
  observed_on      date not null,             -- day, never timestamp
  source_tier      smallint,                  -- 0 telemetry | 1 direct | 2 broker
  contributor_hash bytea not null,            -- salted tenant hash; k-anon counting
  publish_after    timestamptz not null       -- ≥24h delay on private obs
);

create table market_index_snapshots (
  id                       bigint generated always as identity primary key,
  market_cell_id           bigint references market_cells(id),
  computed_at              timestamptz not null default now(),
  level                    numeric,
  spread                   numeric,
  grain                    text not null,     -- cell | route | basin | class
  n_observations           integer,
  n_contributors           integer,
  effective_half_life_hours numeric,
  is_published             boolean not null default false,  -- FALSE until k≥3 at some grain
  method_version           text not null
);

create table demand_snapshots (
  id             bigint generated always as identity primary key,
  market_cell_id bigint references market_cells(id),
  computed_at    timestamptz not null default now(),
  orders         integer,
  open_tonnage   integer,
  ratio          numeric(6,3),
  trend          text
);

create table signal_snapshots (
  id             bigint generated always as identity primary key,
  market_cell_id bigint references market_cells(id),
  computed_at    timestamptz not null default now(),
  oil            jsonb, tc_trend jsonb, ratio jsonb,
  insurance      jsonb, ffa jsonb
);

create table sensitivity_models (
  id                bigint generated always as identity primary key,
  market_cell_id    bigint references market_cells(id),
  basin_id          bigint references regions(id),
  version           text not null,
  coefficients      jsonb,
  pooled_from_basin boolean not null default false,  -- TRUE when cell n too small
  backtest_error    numeric,
  hit_rate          numeric(4,3),
  fitted_at         timestamptz
);

-- ============================================================
-- 4. Eval harness (Eval-Suite-Design v0.2)
-- ============================================================

create table golden_sets (
  id             bigint generated always as identity primary key,
  task           text not null,
  version        integer not null,
  description    text,
  min_cases      integer not null default 50,   -- per stratum
  schema_version text,
  frozen         boolean not null default false,
  created_at     timestamptz not null default now(),
  unique (task, version)
);

create table golden_cases (
  id             bigint generated always as identity primary key,
  golden_set_id  bigint not null references golden_sets(id),
  task           text not null,
  stream         text not null,               -- correction | random | true_negative | adversarial
  input_ref      text,                        -- → R2
  input_text     text,
  expected       jsonb,
  expected_meta  jsonb,                       -- strict_fields[]
  language       text,
  format_cluster text,
  source         text,
  label_quality  jsonb,                       -- {labeled_by, double_labeled, iaa_adjudicated}
  tenant_id      uuid,                        -- nullable; tenant-private stays private
  added_at       timestamptz not null default now(),
  added_by       text
);

create table eval_runs (
  id                 bigint generated always as identity primary key,
  task               text not null,
  model_id           text not null,
  path               text not null,           -- primary | fallback (upstream paths via OpenRouter)
  golden_set_version integer,
  prompt_version     text,
  schema_version     text,
  metrics            jsonb,                   -- per-stratum aggregates + cost
  passed             boolean,
  ran_at             timestamptz not null default now()
);

create table eval_case_results (
  run_id           bigint not null references eval_runs(id),
  case_id          bigint not null references golden_cases(id),
  model_output     jsonb,
  per_field_scores jsonb,
  passed           boolean,
  primary key (run_id, case_id)
);

-- ============================================================
-- 5. Monthly partitions (pre-generated + default safety net)
-- ============================================================

do $$
declare
  cfg record;
  m date;
  part_name text;
begin
  for cfg in select * from (values
    ('messages', 'received_at'),
    ('evidence', 'extracted_at'),
    ('audit_log', 'created_at'),
    ('vessel_positions', 'ts')
  ) as v(tbl, col)
  loop
    for m in select generate_series(date '2026-07-01', date '2027-08-01', interval '1 month')::date
    loop
      part_name := format('%s_%s', cfg.tbl, to_char(m, 'YYYY_MM'));
      execute format(
        'create table if not exists %I partition of %I for values from (%L) to (%L);',
        part_name, cfg.tbl, m::text, (m + interval '1 month')::date::text);
    end loop;
    execute format('create table if not exists %I_default partition of %I default;', cfg.tbl, cfg.tbl);
  end loop;
end $$;

-- ============================================================
-- 6. Row Level Security
-- ============================================================

-- Private plane: tenant isolation (service_role bypasses for workers)
do $$
declare t text;
begin
  foreach t in array array[
    'companies','contacts','messages','logical_sources','evidence',
    'cargo_orders','negotiations','estimates','fixtures','corrections',
    'client_profiles','relationship_notes','outreach_log','sof_documents',
    'laytime_calcs','desks','users'
  ] loop
    execute format('alter table %I enable row level security;', t);
    execute format(
      'create policy tenant_isolation on %I using (tenant_id = current_tenant_id());', t);
  end loop;
end $$;

-- Reference plane + shared plane: readable by all authenticated tenants,
-- writable only by service_role (ingestion/anonymizer workers)
do $$
declare t text;
begin
  foreach t in array array[
    'vessels','vessel_aliases','regions','ports','routes','port_context',
    'route_risk_events','market_cells','insurance_context','vessel_positions',
    'market_observations','market_index_snapshots','demand_snapshots',
    'signal_snapshots','sensitivity_models','golden_sets','golden_cases',
    'eval_runs','eval_case_results','cp_clauses'
  ] loop
    execute format('alter table %I enable row level security;', t);
    execute format(
      'create policy read_all on %I for select using (auth.role() = ''authenticated'');', t);
  end loop;
end $$;
