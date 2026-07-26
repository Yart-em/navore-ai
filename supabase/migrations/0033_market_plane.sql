-- 0033: the market plane (Market-Execution-SOW X1) — identified shared tables,
-- embargo machinery, and the P&C escape hatch.
--
-- THE PIVOT (X0): data heard by any desk becomes visible to every desk in the
-- system, vessel and cargo identity INTACT, on the embargo ladder:
--   tonnage / cargo / quote  — immediate on corroboration
--   firm negotiation data    — 3 hours from event time
--   fixtures                 — 12 hours from fixture time
-- The anonymizer's contract narrows to CONTRIBUTOR anonymity: no desk can ever
-- tell which other desk contributed a datum.
--
-- THE DESIGN DECISION THAT CARRIES THAT CONTRACT: tenant-readable market_*
-- tables contain NO contributor columns at all — no tenant_id, no desk_id, no
-- contributor hash, no evidence ids. Those live ONLY in market_contributions,
-- which has no tenant read path (RLS enabled, zero policies, writes revoked).
-- You cannot leak a column that is not in the table.
--
-- Embargo: rows are written when HEARD with is_released=false and
-- release_at = event_time + interval (clock from EVENT time, never ingestion —
-- a fixture heard 20h late releases at once). The release worker flips due
-- rows and stamps released_at floored to 15-minute buckets (timing
-- side-channel, X1.2). A contribution whose source row is flagged private
-- (X8.2, the P&C hatch) before that moment never releases and never counts.

-- ─────────────────────────── the readable plane ───────────────────────────

create table if not exists market_tonnage (
  id               uuid primary key default gen_random_uuid(),
  identity_key     text not null unique,        -- lib/market/identity.ts tonnageKey
  imo              bigint,
  vessel_name      text,
  dwt              integer,
  vessel_class     text,
  open_port        text,
  open_date        date,
  last_cargo       text,
  corroboration_n  integer not null default 1,  -- distinct non-private contributors (counted, never gated — X1)
  first_heard_at   timestamptz not null,
  release_at       timestamptz not null,
  is_released      boolean not null default false,
  released_at      timestamptz,                 -- 15-min bucketed, never the raw clock
  sanctions_flag   boolean not null default false, -- released WITH the flag, never suppressed (X1.1)
  extractor_version text,
  model_id         text
);

create table if not exists market_cargoes (
  id               uuid primary key default gen_random_uuid(),
  identity_key     text not null unique,        -- cargoKey
  commodity        text,
  qty_mt           numeric,
  load_port        text,
  disch_port       text,
  laycan_from      date,
  laycan_to        date,
  terms_headline   text,                        -- headline terms only, never message verbatim
  account_class    text not null default 'unknown', -- trader|major|operator|unknown (X1.4)
  account_name_encrypted text,                  -- AES-256-GCM (app-side); NULL until extraction grows account fields
  account_name     text,                        -- NULL until a fixture release reveals it (X1.4)
  account_revealed boolean not null default false,
  corroboration_n  integer not null default 1,
  first_heard_at   timestamptz not null,
  release_at       timestamptz not null,
  is_released      boolean not null default false,
  released_at      timestamptz,
  extractor_version text,
  model_id         text
);

create table if not exists market_negos (
  id               uuid primary key default gen_random_uuid(),
  identity_key     text not null unique,        -- negoKey: route × size class × laycan month
  load_port        text,
  disch_port       text,
  size_class       text,
  laycan_month     text,
  -- Counter sequence as LEVELS ONLY: [{value, unit, currency, occurred_at}].
  -- Party names are never stored in this table at all (strip at write — X1),
  -- and moved_by ('us'/'counterparty') is dropped with them: it is a
  -- contributor-relative label, and the direction of travel is visible from
  -- the levels themselves.
  levels           jsonb not null default '[]'::jsonb,
  last_event_at    timestamptz,
  corroboration_n  integer not null default 1,
  first_heard_at   timestamptz not null,
  release_at       timestamptz not null,
  is_released      boolean not null default false,
  released_at      timestamptz,
  extractor_version text,
  model_id         text
);

create table if not exists market_fixtures (
  id               uuid primary key default gen_random_uuid(),
  identity_key     text not null unique,        -- fixtureKey
  imo              bigint,
  vessel_name      text,
  dwt              integer,
  vessel_class     text,
  rate_value       numeric,
  rate_unit        text,
  rate_currency    text,
  rate_basis       text,                        -- NULL until extraction grows basis — §2.6a: basis-unknown never aggregates
  rate_claims      jsonb not null default '[]'::jsonb, -- every claim {rate, basis, confidence, heard_at}; both kept on conflict (X1.3)
  disputed         boolean not null default false,
  aggregable       boolean not null default false,     -- true only with a known basis
  load_port        text,
  disch_port       text,
  laycan_from      date,
  laycan_to        date,
  terms_headline   text,
  charterer_name   text,                        -- named at release (X1.4); NULL until extraction grows account fields
  owner_name       text,
  subs_status      text not null default 'on_subs',    -- on_subs|clean|failed — a LIVING field (X1.5)
  fixed_on         date,
  corroboration_n  integer not null default 1,
  first_heard_at   timestamptz not null,
  release_at       timestamptz not null,
  is_released      boolean not null default false,
  released_at      timestamptz,
  sanctions_flag   boolean not null default false,
  extractor_version text,
  model_id         text
);

-- ─────────────── contributor side table: service-role ONLY ───────────────

create table if not exists market_contributions (
  id              uuid primary key default gen_random_uuid(),
  market_table    text not null,               -- 'market_tonnage' | 'market_cargoes' | 'market_negos' | 'market_fixtures'
  market_row_id   uuid not null,
  contributor_hash text not null,              -- \x<sha256(tenant_id:salt)> — a pseudonym for COUNTING, never gated
  source_table    text not null,               -- 'evidence' | 'fixtures' | 'negotiation_rounds'
  source_id       text not null,               -- uuid as text (evidence's pk is composite)
  release_at      timestamptz not null,        -- THIS contribution's embargo deadline
  heard_at        timestamptz not null,
  unique (market_table, market_row_id, contributor_hash)
);
create index if not exists market_contributions_row_idx on market_contributions (market_table, market_row_id);

comment on table market_contributions is
  'The ONLY place contributor identity exists in the market plane (X1.2). '
  'No tenant read path: RLS enabled, zero policies, writes revoked. The '
  'release worker re-checks source rows for the P&C private flag at flip time '
  'via source_table/source_id — a contribution flagged private before its '
  'embargo never releases and never counts toward corroboration_n.';

-- ─────────────────────────────── RLS ───────────────────────────────
-- Any authenticated tenant reads RELEASED rows (X1.6); writes are service-role
-- only. The class-plane RLS of 0006 is untouched (the pivot adds the market
-- plane; the private plane is unchanged).

alter table market_tonnage enable row level security;
alter table market_cargoes enable row level security;
alter table market_negos enable row level security;
alter table market_fixtures enable row level security;

drop policy if exists market_read on market_tonnage;
create policy market_read on market_tonnage
  for select to authenticated using (is_released = true);
drop policy if exists market_read on market_cargoes;
create policy market_read on market_cargoes
  for select to authenticated using (is_released = true);
drop policy if exists market_read on market_negos;
create policy market_read on market_negos
  for select to authenticated using (is_released = true);
drop policy if exists market_read on market_fixtures;
create policy market_read on market_fixtures
  for select to authenticated using (is_released = true);

revoke insert, update, delete on market_tonnage from anon, authenticated;
revoke insert, update, delete on market_cargoes from anon, authenticated;
revoke insert, update, delete on market_negos from anon, authenticated;
revoke insert, update, delete on market_fixtures from anon, authenticated;

alter table market_contributions enable row level security;   -- zero policies = deny all non-service reads
revoke insert, update, delete on market_contributions from anon, authenticated;
revoke select on market_contributions from anon, authenticated;

-- ─────────────────── P&C hatch + event-time plumbing ───────────────────
-- X8.2: a desk marks a thread/deal private BEFORE its embargo; flagged rows
-- never release. heard_at: fixtures/cargo_orders carry no created_at — the
-- embargo clock needs an event-time fallback (fixed_on ?? heard_at).
-- subs_status (X1.5): fixtures gain the living field the market row mirrors.

alter table fixtures      add column if not exists private boolean not null default false;
alter table fixtures      add column if not exists heard_at timestamptz not null default now();
alter table fixtures      add column if not exists subs_status text;  -- on_subs|clean|failed; null = not stated
alter table cargo_orders  add column if not exists private boolean not null default false;
alter table cargo_orders  add column if not exists heard_at timestamptz not null default now();
alter table negotiations  add column if not exists private boolean not null default false;
alter table evidence      add column if not exists private boolean not null default false;

-- X8.1: the participation-agreement knob (the signup gate itself is the ui lane).
alter table tenants       add column if not exists market_terms_accepted_at timestamptz;

comment on column fixtures.subs_status is
  'on_subs|clean|failed — living. detect-fixtures extracts it; the release '
  'worker propagates the newest state to market_fixtures (X1.5). A fixture '
  'released at 12h that fails subs at 48h flips to failed everywhere.';
