-- 0018: AIS vessel positions (SOW F4/Phase 3).
-- Latest known fix per vessel plus the staleness verdict against the ledger's
-- claimed open position — the "AIS ballast/idle inference" layer: a vessel
-- claiming "open Santos ppt" while sitting off Cape Town is not open in Santos.

create table if not exists vessel_positions (
  imo             bigint primary key references vessels(imo),
  lat             numeric(7,4),
  lon             numeric(8,4),
  speed_kn        numeric(4,1),
  course_deg      numeric(5,1),
  status          text,                        -- underway | anchored | moored
  observed_at     timestamptz not null,
  source          text not null,               -- aisstream | fixture | manual
  created_at      timestamptz not null default now()
);
alter table vessel_positions enable row level security;  -- service-role only

create table if not exists position_checks (
  id              bigint generated always as identity primary key,
  imo             bigint not null references vessels(imo),
  claimed_port    text,
  claimed_at      timestamptz,
  distance_nm     numeric,                     -- routing-engine distance, fix → claimed port
  verdict         text not null,               -- consistent | stale | contradicts
  checked_at      timestamptz not null default now()
);
create index if not exists position_checks_imo_idx on position_checks (imo, checked_at desc);
alter table position_checks enable row level security;  -- service-role only
