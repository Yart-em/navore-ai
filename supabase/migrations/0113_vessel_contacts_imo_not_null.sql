-- 0113: X46.7 — vessel_contacts.imo goes NOT NULL; the imo-less majority gets
-- its honest home.
--
-- 60.6% of the graph (3,202 of 5,282 rows) carried imo null: a
-- company↔contact link wearing a vessel link's clothes — it satisfied the FK,
-- counted in every dashboard tally, and answered no vessel question. This
-- migration resolves-or-moves EVERY null row BEFORE the constraint lands:
--
--   1. resolve by exact vessel name against vessels — ONLY when exactly one
--      vessel carries the name (a name shared by two hulls is never a guess);
--   2. resolve by the curated alias mirror (vessel_aliases, resolved rows at
--      merge confidence ≥0.9) — only when the direct name matched NOTHING;
--   3. everything left moves to company_contacts — what it always was: a
--      company-grade link, keeping the vessel name it claims (promotable by
--      the resolver when the name later resolves), id preserved for
--      traceability;
--   4. alter column imo set not null — Postgres itself re-checks: one null
--      left and the whole apply aborts loudly.
--
-- The write lane (lib/mining/graph.ts) reroutes name-only sightings to
-- company_contacts from the same commit, so the constraint breaks nothing.

-- ─── company_contacts: the honest company-grade link ───
create table if not exists company_contacts (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants(id),
  desk_id          uuid references desks(id),
  company_id       uuid references companies(id),
  contact_id       uuid references contacts(id),
  relation         text not null check (relation in ('owns','operates','commercial_operator','brokers','seeks_cargo_for','mentioned')),
  access_kind      text check (access_kind in ('direct_owner','via_broker','registry_only')),
  evidence_source  text check (evidence_source in ('desk_chat','desk_email','attachment','registry','web_resolution','user_supplied')),
  vessel_name      text,                    -- the hull the link CLAIMS, unresolved — the resolver's worklist; null = a pure company link
  first_seen_at    timestamptz,
  last_seen_at     timestamptz,
  n_observations   integer not null default 1,
  source_message_id uuid,                   -- no FK: messages is partitioned (same as vessel_contacts)
  speaker          text,
  artifact_kind    text,
  source_tier      text,
  as_of            timestamptz,
  sign             smallint not null default 1 check (sign in (-1, 1)),
  disputed         boolean not null default false,
  ais_witness      boolean not null default false,
  moved_from       text,                    -- 'x46_7_vessel_contacts' on the migration's rows; null = written here directly
  created_at       timestamptz not null default now()
);

comment on table company_contacts is 'X46.7: the company-grade link — "we talk to this company" with no hull resolved. vessel_name set = an unresolved-vessel claim (the resolver promotes it to vessel_contacts when the name resolves); null = a pure company link. What a null-IMO vessel_contacts row always meant, said honestly.';

create index if not exists company_contacts_tenant_idx on company_contacts (tenant_id, last_seen_at desc);
create index if not exists company_contacts_company_idx on company_contacts (company_id) where company_id is not null;
create index if not exists company_contacts_vessel_name_idx on company_contacts (tenant_id, vessel_name) where vessel_name is not null;

alter table company_contacts enable row level security;
drop policy if exists tenant_read on company_contacts;
create policy tenant_read on company_contacts for select
  using (tenant_id = current_tenant_id());
revoke insert, update, delete on company_contacts from anon, authenticated;

-- ─── 0. the editor-timeout fix: the backfill UPDATEs correlate
--    lower(btrim(name)) per row — without these indexes every row is a full
--    scan and the statement dies at the SQL editor's upstream timeout ───
create index if not exists vessels_name_norm_idx on vessels (lower(btrim(name)));
create index if not exists vessel_aliases_alias_norm_idx on vessel_aliases (lower(btrim(alias)));

-- ─── 1. resolve by exact vessel name (unique matches only) ───
update vessel_contacts vc
set imo = v.imo
from vessels v
where vc.imo is null
  and vc.vessel_name is not null
  and lower(btrim(v.name)) = lower(btrim(vc.vessel_name))
  and (select count(*) from vessels vv where lower(btrim(vv.name)) = lower(btrim(vc.vessel_name))) = 1;

-- ─── 2. resolve by the curated alias mirror (only when the direct name matched nothing) ───
update vessel_contacts vc
set imo = va.imo
from vessel_aliases va
where vc.imo is null
  and vc.vessel_name is not null
  and va.imo is not null
  and va.confidence >= 0.9
  and lower(btrim(va.alias)) = lower(btrim(vc.vessel_name))
  and (select count(*) from vessel_aliases vv where vv.imo is not null and vv.confidence >= 0.9 and lower(btrim(vv.alias)) = lower(btrim(vc.vessel_name))) = 1
  and not exists (select 1 from vessels v where lower(btrim(v.name)) = lower(btrim(vc.vessel_name)));

-- ─── 3. the genuinely company-only rows move, id preserved ───
insert into company_contacts (
  id, tenant_id, desk_id, company_id, contact_id, relation, access_kind, evidence_source,
  vessel_name, first_seen_at, last_seen_at, n_observations, source_message_id, speaker,
  artifact_kind, source_tier, as_of, sign, disputed, ais_witness, moved_from
)
select
  id, tenant_id, desk_id, company_id, contact_id, relation, access_kind, evidence_source,
  vessel_name, first_seen_at, last_seen_at, n_observations, source_message_id, speaker,
  artifact_kind, source_tier, as_of, sign, disputed, ais_witness, 'x46_7_vessel_contacts'
from vessel_contacts
where imo is null
on conflict (id) do nothing;

delete from vessel_contacts where imo is null;

-- ─── 4. the constraint — the DB itself proves zero nulls remain ───
alter table vessel_contacts alter column imo set not null;

comment on column vessel_contacts.imo is 'X46.7: NOT NULL — the graph answers by hull or it does not answer. Company-grade links live in company_contacts.';

notify pgrst, 'reload schema';
