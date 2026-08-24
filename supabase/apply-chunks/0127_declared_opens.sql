-- 0127 — X55.7: declared_opens finally gets its migration.
--
-- The table has existed live-but-interim since X42.6 (the 2026-08-05 folder
-- import hand-loaded 266 latest opens; last-write-wins per vessel_name+dwt is
-- enforced by the record_declared_open writer, not a constraint). Until now
-- it had NO migration of its own — every reader was defensive and a shape
-- drift surfaced as a named gap. X55.7 ends the third state: LEGITIMACY now
-- (this migration + the ONE shared validity rule, lib/vessels/declared-opens,
-- consumed by all four readers); ABSORPTION into the evidence lane stays the
-- END state, gated on the measured parity pair (declared_opens_parity on the
-- open-tonnage read — X42.18's own condition: measure it, never assume it).
--
-- THE SHAPE is what the readers select: tenant scoping, the vessel, her dwt,
-- the open position text (port and/or area), the declared window AS TEXT
-- (the desk records what was heard — "prompt", "END JUNE" — and the X42.21d
-- validity rule parses what it can; an unparseable end decays as
-- heard_at + 10d, never expires early), when it was heard, provenance.
--
-- ACCESS MODEL (the rls-lint pattern): tenant-scoped SELECT for the desk and
-- the read APIs; writes by the service role (the MCP record_declared_open
-- desk write, the hand-loads); DML revoked from anon/authenticated.

create table if not exists declared_opens (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  vessel_name    text not null,
  dwt            numeric,
  open_port      text,
  open_area      text,
  open_date_from text,
  open_date_to   text,
  heard_at       timestamptz not null default now(),
  source         text,
  created_at     timestamptz not null default now()
);

comment on table declared_opens is '0127 (X55.7 / X42.6): owner-declared open positions — a vessel SAYING "open Constanta 14/8", the X44.10 first-class candidate source. Live-but-interim since the 2026-08-05 folder import; legitimacy now, absorption into the evidence lane is the END state gated on the measured declared_opens_parity pair (X42.18). Validity: declared end + 3d, else heard_at + 10d decay — the ONE rule in lib/vessels/declared-opens every reader consumes.';
comment on column declared_opens.open_date_to is 'Free text as heard ("2026-08-20", "prompt", "END JUNE") — the X42.21d validity rule parses what it can; an unparseable end rides the heard_at + 10d decay class, never expires early.';
comment on column declared_opens.source is 'Provenance per row: vessels_folder_export (the X42.6 hand-load), mcp_desk (record_declared_open).';

alter table declared_opens enable row level security;

drop policy if exists tenant_read on declared_opens;
create policy tenant_read on declared_opens for select using (tenant_id = (select current_tenant_id()));

revoke insert, update, delete on declared_opens from anon, authenticated;

create index if not exists declared_opens_tenant_window_idx on declared_opens (tenant_id, open_date_to);
create index if not exists declared_opens_tenant_heard_idx on declared_opens (tenant_id, heard_at);

notify pgrst, 'reload schema';
