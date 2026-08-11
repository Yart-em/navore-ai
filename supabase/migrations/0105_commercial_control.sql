-- 0105 — X45.1a: the COMMERCIAL-CONTROL fleet plane. fleet-sync (X45.1) builds
-- the REGISTRY plane — the tonnage a company owns/manages per the ownership
-- directory. This is the second plane: tonnage a company CONTROLS commercially
-- without owning it (TC operators, time-charterers), accrued from EVIDENCE —
-- circulars naming operator+vessels, TC disclosures — one link per
-- (company, hull, source) carrying the source, its date, and a validity
-- window. A link past its window drops out of "controls now" and stays in
-- history (the row is never deleted by the window).
--
-- Keying (X39.1 rungs 1–2 ONLY): company IMO when the company carries one,
-- else the verified domain — NEVER the comms name (a name is a claim, not an
-- identity; the risk gate inherits through these keys, so a fuzzy key would
-- be a fuzzy inheritance).

create table if not exists commercial_control_links (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  company_id   uuid references companies(id),   -- the desk's company row when resolved
  company_imo  bigint,                          -- rung 1: present when the company carries an IMO
  domain       text,                            -- rung 2: the verified domain, normalized lowercase — THE key when no company IMO
  imo          bigint,                          -- the controlled hull; null only while her own identity is unresolved (the link still quotes the name)
  vessel_name  text,                            -- as the evidence named her
  kind         text not null,                   -- 'commercial_control'
  source       text not null,                   -- 'circular:<message_id>' | 'tc_disclosure:<id>' | …
  source_date  timestamptz not null,            -- the evidence's own date
  valid_from   timestamptz not null,            -- the window the control claim covers
  valid_until  timestamptz,                     -- null = open-ended; past it the link is history
  created_at   timestamptz not null default now()
);

comment on table commercial_control_links is 'X45.1a: the commercial-control fleet — TC tonnage a company controls without owning, accrued from circulars and TC disclosures. Each link names its source + date and carries a validity window; past the window it drops out of "controls now" and stays in history. Keyed co:imo when the company has an IMO, else co:domain — never the comms name.';

alter table commercial_control_links enable row level security;
drop policy if exists tenant_read on commercial_control_links;
create policy tenant_read on commercial_control_links for select
  using (tenant_id = current_tenant_id());
-- the ratchet: writes go through the service-role workers only
revoke insert, update, delete on commercial_control_links from anon, authenticated;

create index if not exists commercial_control_links_imo on commercial_control_links (tenant_id, imo);
create index if not exists commercial_control_links_domain on commercial_control_links (tenant_id, domain);
create index if not exists commercial_control_links_company_imo on commercial_control_links (tenant_id, company_imo);
