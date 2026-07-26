-- 0019: F5 negotiation vertical — hot-path quotes, priced options, ladder rounds.
--
-- The outreach half of F5 (guardrails, cooldowns, approval gate) already exists
-- in lib/outreach; this is the negotiation half: what happens once a
-- counterparty actually quotes at us.

-- ---------------------------------------------------------------------------
-- quote_indications — every rate we HEAR, with its basis.
--
-- A "TC rate" is not one thing (Estimator-Spec §2.6a). Fronthaul, backhaul,
-- round voyage and period differ by thousands of $/day for the same ship, and
-- APS vs DOP shifts the effective rate by the whole ballast cost. So a rate is
-- stored WITH its basis, and a rate whose basis could not be parsed is marked
-- `basis_known = false` and EXCLUDED from cell aggregation — an unknown-basis
-- rate in the index is poison, and silently averaging one in is worse than
-- having no number at all.
-- ---------------------------------------------------------------------------
create table if not exists quote_indications (
  id                 uuid primary key default gen_random_uuid(),
  tenant_id          uuid not null references tenants(id),
  negotiation_id     uuid references negotiations(id) on delete set null,
  thread_id          uuid references chat_threads(id) on delete set null,
  source_message_id  uuid,
  imo                bigint references vessels(imo),
  market_cell_id     bigint references market_cells(id),

  /** {value, unit, currency} — the number as heard, never re-scaled. */
  rate               jsonb not null,
  /** {trip_type, delivery, redelivery_range, direction} — §2.6a. */
  rate_basis         jsonb not null default '{}'::jsonb,
  basis_known        boolean not null default false,
  /** Why the basis could not be established, when it could not. */
  basis_gap          text,

  /** firm | indication ('ideas' are NOT firm offers — never conflate them). */
  firmness           text not null default 'indication',
  /** Which party quoted: us | counterparty. */
  quoted_by          text not null,

  extractor_version  text not null,
  model_id           text,
  confidence         numeric(4,3),
  latency_ms         integer,
  heard_at           timestamptz not null default now(),
  created_at         timestamptz not null default now(),

  constraint quote_indications_firmness_ck check (firmness in ('firm', 'indication')),
  constraint quote_indications_quoted_by_ck check (quoted_by in ('us', 'counterparty'))
);

create index if not exists quote_indications_negotiation_idx
  on quote_indications (tenant_id, negotiation_id, heard_at desc);
-- The aggregation path reads only basis-known quotes; make that the cheap query.
create index if not exists quote_indications_aggregable_idx
  on quote_indications (market_cell_id, heard_at desc)
  where basis_known and market_cell_id is not null;

alter table quote_indications enable row level security;
drop policy if exists tenant_isolation on quote_indications;
create policy tenant_isolation on quote_indications using (tenant_id = current_tenant_id());

-- ---------------------------------------------------------------------------
-- negotiation_rounds — the ladder, typed.
--
-- negotiations.ladder_events is jsonb, which is fine for display and useless
-- for statistics. Relationship notes are computed FROM this: opening premium,
-- concession per round, who moved last, how many rounds to settle. Those are
-- the numbers no market feed can sell, so they get a real table.
-- ---------------------------------------------------------------------------
create table if not exists negotiation_rounds (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  negotiation_id  uuid not null references negotiations(id) on delete cascade,
  counterparty_id uuid references companies(id),
  round_no        integer not null,
  moved_by        text not null,                    -- us | counterparty
  quote_id        uuid references quote_indications(id) on delete set null,
  value           numeric,
  unit            text,
  currency        text,
  occurred_at     timestamptz not null default now(),
  constraint negotiation_rounds_moved_by_ck check (moved_by in ('us', 'counterparty')),
  unique (negotiation_id, round_no, moved_by)
);

create index if not exists negotiation_rounds_cp_idx
  on negotiation_rounds (tenant_id, counterparty_id, occurred_at desc);

alter table negotiation_rounds enable row level security;
drop policy if exists tenant_isolation on negotiation_rounds;
create policy tenant_isolation on negotiation_rounds using (tenant_id = current_tenant_id());

-- ---------------------------------------------------------------------------
-- negotiations gains the counterparty link the ladder statistics need.
-- ---------------------------------------------------------------------------
alter table negotiations add column if not exists counterparty_id uuid references companies(id);
alter table negotiations add column if not exists acting_for text;
create index if not exists negotiations_counterparty_idx
  on negotiations (tenant_id, counterparty_id);

-- ---------------------------------------------------------------------------
-- The deal → fixture and deal → estimate links the negotiation vertical needs.
--
-- Both were assumed to exist and do not. The consequences were not "a feature
-- is missing" but "a wrong number is published":
--
--   * fixtures had no negotiation_id, so the relationship worker's select
--     errored (42703), the error was swallowed into a warnings array, and every
--     counterparty was written with reliability = 0.000 — "has never fixed with
--     us" stated as measured fact.
--   * estimates had no cargo_order_id, so the copilot's deal→estimate fallback
--     could never resolve and every quote came back blocked unless the caller
--     hand-passed an estimate_id.
-- ---------------------------------------------------------------------------
alter table fixtures add column if not exists negotiation_id uuid references negotiations(id);
create index if not exists fixtures_negotiation_idx on fixtures (tenant_id, negotiation_id);

alter table estimates add column if not exists cargo_order_id uuid references cargo_orders(id);
-- The copilot resolves the anchor by cargo order; without this it is a seq scan.
create index if not exists estimates_cargo_order_idx
  on estimates (tenant_id, cargo_order_id, created_at desc);

-- A negotiation may also point straight at the estimate it argues from, which
-- is the unambiguous link when a cargo has been priced more than once.
alter table negotiations add column if not exists estimate_id uuid references estimates(id);

-- ---------------------------------------------------------------------------
-- Basis-dimension the market plane (Estimator-Spec §2.6a rule 2).
--
-- Without this the whole basis-safety apparatus is decoration. verify.ts
-- refuses to compare a rate to a cell whose basis it cannot confirm — correct —
-- but nothing could ever set that basis, so the refusal fired on 100% of
-- traffic: no market comparison, no `strong` verdict, and the counter fell back
-- to "their number already beats your breakeven, take it" on every workable
-- quote. Correct code behind a gate that could not open.
--
-- "rate basis" here is the aggregation key from lib/negotiation/basis.ts:
-- `<trip_type>|<delivery>`, e.g. "round_voyage|aps".
-- ---------------------------------------------------------------------------
alter table market_observations add column if not exists rate_basis jsonb;
alter table market_observations add column if not exists basis_key text;
create index if not exists market_observations_basis_idx
  on market_observations (market_cell_id, basis_key, observed_on desc)
  where basis_key is not null;

alter table market_index_snapshots add column if not exists basis_key text;
create index if not exists market_index_snapshots_basis_idx
  on market_index_snapshots (market_cell_id, basis_key, computed_at desc);

comment on column market_index_snapshots.basis_key is
  'Trip type and delivery terms this level was aggregated on. NULL means the '
  'snapshot pools bases and must NOT be compared to a basis-specific rate — a '
  'fronthaul and a backhaul level are different markets.';

-- ---------------------------------------------------------------------------
-- relationship_notes: provenance + the sample size behind every statistic.
--
-- A settle pattern computed from two deals is not a pattern. Without n and the
-- basis on the row, a consumer cannot tell a fitted number from a coincidence,
-- and "this counterparty always concedes 4%" gets quoted at a desk as fact.
-- ---------------------------------------------------------------------------
alter table relationship_notes add column if not exists n_negotiations integer not null default 0;
alter table relationship_notes add column if not exists n_fixtures integer not null default 0;
alter table relationship_notes add column if not exists thin boolean not null default true;
alter table relationship_notes add column if not exists derivation jsonb;
-- opening_premium is a FRACTION (0.083 = opens 8.3% high) but the column is
-- numeric(5,2), which rounds it to 0.08 and silently floors anything under
-- 0.5% to 0.00 — indistinguishable from "opens at the settle price".
alter table relationship_notes alter column opening_premium type numeric(6,4);
-- NOT partial. relationship.ts upserts with ON CONFLICT (tenant_id,
-- counterparty_id), and Postgres cannot infer a PARTIAL index from an
-- ON CONFLICT clause that omits its predicate — it raises 42P10. That exact
-- shape silently killed the vessel_aliases merge queue (0006 + resolve.ts):
-- every write failed, the error was never checked, and the queue stayed empty
-- for months. A plain unique index is inferrable, and rows with a NULL
-- counterparty_id are unconstrained anyway because NULLs compare distinct.
create unique index if not exists relationship_notes_cp_uidx
  on relationship_notes (tenant_id, counterparty_id);

comment on column relationship_notes.thin is
  'True while the sample is below the floor. Consumers must degrade to '
  'qualitative language rather than quoting a fitted number.';
