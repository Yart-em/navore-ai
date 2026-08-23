-- 0125 — X52.9 item 5 (X47.C.23): people_search_results — the people-search
-- producer's OWN staging table.
--
-- THE DEFECT: the X42.16 people-search producer had no staging table, so its
-- output drifted toward `leads` — which is the SaaS pricing-signups table
-- (0073: plan, name, company, phone, corporate email, enable-and-lock).
-- Web-found counterparty people are not signups and never belonged anywhere
-- near it.
--
-- THE SHAPE: one row per found person, the person payload verbatim (jsonb),
-- provenance per row (the producer, the page URL the person came from, the
-- run's search note). This is STAGING, not the book: nothing here is a
-- contact — the X40.12/X46.6 adjudication gates remain the ONLY way into
-- contacts (X47.C.23: "NOTHING enters contacts except through the existing
-- confirmation gates").
--
-- READ-PATH NOTE: rows previously parked in `leads` STAY there as history —
-- no data move; the producer simply stops writing there and lands here.
--
-- ACCESS MODEL (the rls-lint pattern): tenant-scoped SELECT for the desk's
-- own review, writes by the service role from the enrichment pipeline; DML
-- revoked from anon/authenticated.

create table if not exists people_search_results (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  company_id   uuid references companies(id),
  company_name text,
  domain       text,
  person       jsonb not null,
  provenance   jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now()
);

comment on table people_search_results is '0125 (X52.9.5 / X47.C.23): staging for the X42.16 people-search producer — one row per web-found person, payload + provenance, tenant-scoped. NOT contacts: the adjudication gates are the only way into the book. `leads` is SaaS signups (0073); historical rows stay there, the producer writes here.';
comment on column people_search_results.person is 'The producer''s PersonRecord verbatim (X42.16): {name, title, email, phone, linkedin_url, source_url}.';
comment on column people_search_results.provenance is '{producer:"people_search", via, source_url, search_note} — where the person came from, never a guess.';

alter table people_search_results enable row level security;

drop policy if exists tenant_read on people_search_results;
create policy tenant_read on people_search_results for select using (tenant_id = (select current_tenant_id()));

revoke insert, update, delete on people_search_results from anon, authenticated;

notify pgrst, 'reload schema';
