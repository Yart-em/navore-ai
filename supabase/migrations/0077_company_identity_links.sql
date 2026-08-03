-- 0077: X39 — company identity & the vessel⇄operator link.
--
-- Companies get the identity discipline vessels already had (the X39.1
-- ladder: co:imo / co:domain / co:name+country as a CLAIM, never a fuzzy
-- join), and every link becomes a claim with provenance, age and sign —
-- never a bare fact (X39.2).

-- ─── vessel_contacts: the claim columns ───

-- X39.9: the relation vocabulary gains commercial_operator (first-person
-- inventory — "WE have her" in the counterparty's own voice, which no
-- registry will ever know). 0070's CHECK is narrow; replace it.
alter table vessel_contacts drop constraint if exists vessel_contacts_relation_check;
alter table vessel_contacts add constraint vessel_contacts_relation_check
  check (relation in ('owns','operates','commercial_operator','brokers','seeks_cargo_for','mentioned'));

alter table vessel_contacts add column if not exists source_tier text;
comment on column vessel_contacts.source_tier is 'X39.2: counterparty_said (their OWN message about their OWN ship, strongest) > market_corroborated (N independent voices after common-root dedup) > registry (vendor ownership record, as_of = the VENDOR''s modified_at, not our fetch time) > web_resolution. Name-string inference is not a tier: it is a banned write path.';

alter table vessel_contacts add column if not exists as_of timestamptz;
comment on column vessel_contacts.as_of is 'X39.2 freshness: the date the claim was TRUE — a registry link carries the vendor''s modified_at (ZIFONA''s said 2022-11-28 and that fact was the whole story), a desk link carries the message date. Decay keys on this, never on insert time.';

alter table vessel_contacts add column if not exists sign smallint not null default 1;
comment on column vessel_contacts.sign is 'X39.2: +1 a route, −1 a NEGATIVE link — "company X does NOT operate vessel Y", evidence quoted, dated. A counterparty''s denial about their own fleet supersedes every other tier, and the tombstone stops the next resolution run silently re-creating the wrong link.';
-- the column the denial doctrine keys on admits exactly two values — a 0 or a
-- 7 would read as positive at the compose gate and invisible at the ops count
alter table vessel_contacts drop constraint if exists vessel_contacts_sign_check;
alter table vessel_contacts add constraint vessel_contacts_sign_check check (sign in (-1, 1));

alter table vessel_contacts add column if not exists disputed boolean not null default false;
comment on column vessel_contacts.disputed is 'X39.9.5: two parties both claim her first-person within the decay window — both kept, outbound routes to the most recent first-person claimant, never silently merged.';

alter table vessel_contacts add column if not exists ais_witness boolean not null default false;
comment on column vessel_contacts.ais_witness is 'X39.9.6: the AIS witness stamped — the claimed operator''s stated intention matched subsequently observed movement (destination_text on the position fix agrees with the claim). Free evidence the counterparty cannot fake retroactively.';

create index if not exists vessel_contacts_sign_idx on vessel_contacts (tenant_id, sign) where sign < 0;

-- ─── companies: the identity columns (X39.1/X39.3) ───
alter table companies add column if not exists company_imo bigint;
comment on column companies.company_imo is 'X39.1 rung 1: the company''s own IMO number (the ownership add-on returns it — operator_imo on the record). The only company key that is an identity by construction.';

alter table companies add column if not exists domain text;
comment on column companies.domain is 'X39.1 rung 2: the verified domain — mail traffic proves it; it survives renames and spelling. Normalized lowercase at write time (X39.6).';

alter table companies add column if not exists country text;
comment on column companies.country is 'X39.1 rung 3 disambiguator: co:name:<normalized>:<country> — a CLAIM, not an identity (same doctrine as fix #15''s DWT band).';

alter table companies add column if not exists parent_group uuid references companies(id);
comment on column companies.parent_group is 'X39.3: the group relation (Deval group ⊃ Ali Haydar Deval Denizcilik ⊃ DEVBULK). A person''s channel attaches to the SPECIFIC entity, never the group.';

-- ─── company_aliases (mirror of vessel_aliases) ───
create table if not exists company_aliases (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null references tenants(id),
  company_id  uuid references companies(id),
  alias       text not null,              -- normalized at write time (X39.6)
  confidence  numeric(3,2) not null default 0.9,
  source      text,                       -- registry | desk_chat | desk_email | web_resolution | crm_import
  created_at  timestamptz not null default now(),
  unique (tenant_id, alias, company_id)
);

comment on table company_aliases is 'X39.1: spellings and transliterations (Carkiroglu vs Cakiroglu, the literal TAB inside an op string) with confidence and source. Fuzzy name similarity is only ever a candidate generator for the merge queue — never a join condition.';

alter table company_aliases enable row level security;
drop policy if exists tenant_read on company_aliases;
create policy tenant_read on company_aliases for select
  using (tenant_id = current_tenant_id());
revoke insert, update, delete on company_aliases from anon, authenticated;

notify pgrst, 'reload schema';
