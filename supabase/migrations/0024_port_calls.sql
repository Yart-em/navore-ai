-- 0024: per-vessel port-call history (SOW F4 "exotic destinations").
-- Inferred from AIS fixes: a vessel slow/stationary near a routing port is
-- calling at it. Port-call history proves which vessels ACTUALLY trade to an
-- exotic destination — the only honest answer to "who calls there?".

create table if not exists port_calls (
  id             bigint generated always as identity primary key,
  imo            bigint not null references vessels(imo),
  port           text not null,               -- UN/LOCODE when resolvable
  first_seen_at  timestamptz not null,
  last_seen_at   timestamptz not null,
  departed_at    timestamptz,                 -- null while the call is open
  fixes_count    integer not null default 1,
  source         text not null,               -- aisstream | fixture
  inferred_note  text,
  unique (imo, port, first_seen_at)
);
create index if not exists port_calls_port_idx on port_calls (port, last_seen_at desc);
create index if not exists port_calls_imo_idx on port_calls (imo, last_seen_at desc);
alter table port_calls enable row level security;  -- service-role only
