-- 0061: vessel_ownership — the Datalastic Vessel Ownership add-on record
-- (X16.1, purchased & live-verified 2026-07-29): beneficial_owner, operator,
-- technical_manager, commercial_manager — each with a COMPANY IMO (the exact
-- entity key X16.2a's confirmation ladder is keyed on) and country — plus
-- flag, class society, built year, dwt, and the REGISTRY name (which diverges
-- from the AIS broadcast name; divergences go to vessel_aliases).
-- Coverage is partial by vendor: a row with all parties null is HONEST data
-- (the X16.2 waterfall is the fallback), never a failed row.

create table if not exists vessel_ownership (
  imo                        bigint primary key references vessels(imo),
  registered_name            text,
  beneficial_owner           text,
  beneficial_owner_imo       bigint,
  beneficial_owner_country   text,
  operator                   text,
  operator_imo               bigint,
  operator_country           text,
  technical_manager          text,
  technical_manager_imo      bigint,
  technical_manager_country  text,
  commercial_manager         text,
  commercial_manager_imo     bigint,
  commercial_manager_country text,
  flag                       text,
  class_society              text,
  pi_club                    text,  -- P&I club as recorded (null = not covered) — a real screening data point
  built_year                 smallint,
  dwt                        integer,
  -- the X16.2a tier: an ownership-add-on record IS registry_confirmed by
  -- construction; the lower tiers belong to the waterfall leads, not here
  confirmation_tier          text not null default 'registry_confirmed',
  source                     text not null default 'datalastic_ownership_addon',
  fetched_at                 timestamptz not null default now()
);

alter table vessel_ownership enable row level security;
drop policy if exists read_all on vessel_ownership;
create policy read_all on vessel_ownership for select using (auth.role() = 'authenticated');

comment on table vessel_ownership is 'X16.1: licensed ownership record per vessel (Datalastic ownership add-on, unlimited on the reports subscription). Company IMOs are exact entity keys — name similarity is never evidence at any tier (X16.2a).';

-- X16.3: history backfill marks its port calls — reconstructed from
-- /vessel_history fixes by the dwell logic, not observed live by the worker.
alter table port_calls add column if not exists backfilled boolean not null default false;

comment on column port_calls.backfilled is 'X16.3: reconstructed from a vessel_history pull (window-tier doctrine: 30-60 d wave-1, 90 d repeat-trader, 365 d near-fixture DD) — not observed live.';

notify pgrst, 'reload schema';
