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

-- ─── the candidate map (compute-then-elect; APPLIED FORM 2026-08-13) ───
-- The original row-at-a-time resolve both TIMED OUT (correlated count over
-- 33k vessels per row) and COLLIDED on vessel_contacts_tenant_vessel_key_uidx
-- (two alias spellings of one hull resolving onto one (tenant, hull, contact,
-- relation) key). This form computes the whole candidate map once, elects ONE
-- winner per target key, and folds every other resolvable row into the
-- survivor. Same rules: unique vessel name first; curated alias only when the
-- name matches NO vessel.
create temp table _res as
with unique_names as (
  select lower(btrim(name)) as k, min(imo) as imo
  from vessels where name is not null
  group by 1 having count(*) = 1
),
vessel_names as (
  select distinct lower(btrim(name)) as k from vessels where name is not null
),
unique_aliases as (
  select lower(btrim(alias)) as k, min(imo) as imo
  from vessel_aliases
  where imo is not null and confidence >= 0.9 and alias is not null
  group by 1 having count(*) = 1
)
select vc.id, vc.tenant_id, vc.contact_id, vc.relation, vc.last_seen_at, vc.n_observations,
       coalesce(un.imo, case when vn.k is null then ua.imo end) as rimo
from vessel_contacts vc
left join unique_names un on un.k = lower(btrim(vc.vessel_name))
left join vessel_names vn on vn.k = lower(btrim(vc.vessel_name))
left join unique_aliases ua on ua.k = lower(btrim(vc.vessel_name))
where vc.imo is null and vc.vessel_name is not null
  and coalesce(un.imo, case when vn.k is null then ua.imo end) is not null;

create temp table _winners as
select distinct on (r.tenant_id, r.rimo, r.contact_id, r.relation) r.id, r.rimo
from _res r
where not exists (
  select 1 from vessel_contacts ex
  where ex.tenant_id = r.tenant_id and ex.imo = r.rimo
    and ex.contact_id is not distinct from r.contact_id and ex.relation = r.relation)
order by r.tenant_id, r.rimo, r.contact_id, r.relation, r.id;

update vessel_contacts vc
set imo = w.rimo
from _winners w
where vc.id = w.id;

-- every other resolvable row is a duplicate claim: fold observations into the
-- survivor (pre-existing or just-elected), then delete
create temp table _folds as
select distinct on (r.id) r.id as dup_id, ex.id as keep_id, r.last_seen_at, r.n_observations
from _res r
join vessel_contacts ex
  on ex.tenant_id = r.tenant_id and ex.imo = r.rimo
 and ex.contact_id is not distinct from r.contact_id and ex.relation = r.relation
where r.id not in (select id from _winners)
order by r.id, ex.id;

update vessel_contacts ex
set last_seen_at = greatest(coalesce(ex.last_seen_at, f.max_seen), coalesce(f.max_seen, ex.last_seen_at)),
    n_observations = ex.n_observations + f.obs
from (select keep_id, max(last_seen_at) as max_seen, sum(n_observations)::int as obs
      from _folds group by 1) f
where ex.id = f.keep_id;

delete from vessel_contacts where id in (select dup_id from _folds);

-- ─── the genuinely company-only rows move, id preserved ───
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

-- ─── the constraint — the DB itself proves zero nulls remain ───
alter table vessel_contacts alter column imo set not null;

comment on column vessel_contacts.imo is 'X46.7: NOT NULL — the graph answers by hull or it does not answer. Company-grade links live in company_contacts.';

notify pgrst, 'reload schema';
