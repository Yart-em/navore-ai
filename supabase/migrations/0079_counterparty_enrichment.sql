-- 0079: counterparty enrichment — the partner-supplied owner/broker list
-- resolved from a bare mailbox to a classified, fleet-linked, lane-tagged
-- company.
--
-- Doctrine carried forward, not re-invented:
--   X39.1  the domain is the company identity key (rung 2), name is a claim
--   X39.2  every link is a claim with provenance, age and sign
--   X16.2a an IMO is accepted only after the registry gate agrees
--   0077   fuzzy name similarity generates candidates, never joins
--
-- The one genuinely new idea here: `classification` is MULTI-LABEL. A small
-- Turkish/Greek outfit is routinely owner + operator + broker at once, and
-- collapsing that to companies.role (single text, 0001) is what makes the
-- approach wrong — an owner-operator who also brokers is a different target
-- than a pure broker. companies.role is left alone for back-compat; new
-- writers read classification.

-- ─── companies: enrichment columns ───

alter table companies add column if not exists domain_root text;
comment on column companies.domain_root is 'Registrable root of domain (PSL-approx, two-level suffixes handled). Group detection candidate ONLY — shared root is not proof of one legal entity (X39.3), it feeds the merge queue.';

alter table companies add column if not exists lane text
  check (lane in ('corporate','freemail','ms_tenant'));
comment on column companies.lane is 'Stage 0 split. corporate = resolvable by domain, the main pipeline. freemail = no domain to resolve; people-search on mailbox name + partner "who is this?" pass. ms_tenant = *.onmicrosoft.com, a real company behind a Microsoft vanity domain whose public site lives elsewhere.';

alter table companies add column if not exists classification jsonb;
comment on column companies.classification is 'Stage 2, MULTI-LABEL with one primary: {primary, labels[], evidence:[{label, quote, url}], confidence}. Vocabulary: shipowner | commercial operator | technical manager | charterer/cargo owner | chartering broker | S&P broker | port agent | bunker trader/supplier | forwarder | surveyor | crewing | other | unclassified. A label REQUIRES a cited on-page quote — no evidence writes `unclassified`, never a guess (the navore rule). Small outfits legitimately carry 2-3 labels.';

alter table companies add column if not exists operational_status text
  check (operational_status in ('active','probably_dormant','dead','unknown'));
comment on column companies.operational_status is 'Stage 3, cheap-signal stack in cost order: website alive → recent mentions (recency=year) → linked fleet moving on AIS (Stage 4 feedback) → LinkedIn activity. Never inferred from a dead website alone — a dormant site with vessels underway is active.';

alter table companies add column if not exists status_evidence jsonb;
comment on column companies.status_evidence is 'Which signals fired, each with its as_of. {website_alive, recent_mentions:[{url,date}], fleet_moving, linkedin_active}.';

alter table companies add column if not exists enrichment_stage smallint not null default 0;
comment on column companies.enrichment_stage is 'Highest stage completed (0-5). Lets a run resume without re-spending on finished companies.';

alter table companies add column if not exists enriched_at timestamptz;

create index if not exists companies_domain_idx on companies (tenant_id, domain) where domain is not null;
create index if not exists companies_lane_stage_idx on companies (tenant_id, lane, enrichment_stage);
create index if not exists companies_classification_primary_idx
  on companies (tenant_id, (classification->>'primary'));

-- ─── contacts: what Stage 0 can honestly say about a mailbox ───

alter table contacts add column if not exists localpart_kind text;
comment on column contacts.localpart_kind is 'role | person_first_last | person_initial_surname | person_probable | unknown. Shape of the mailbox local part.';

alter table contacts add column if not exists is_role_mailbox boolean not null default false;
comment on column contacts.is_role_mailbox is 'chartering@, ops@, info@ — a DESK, not a person. Strong Stage 2 signal (a chartering@ implies a chartering desk) but must never be written as a contact name, and never personalised in outreach.';

alter table contacts add column if not exists candidate_name text;
comment on column contacts.candidate_name is 'Name INFERRED from an unambiguous first.last local part. A candidate for Stage 1 confirmation, never a fact — contacts.name stays null until confirmed. Writing this into an email greeting is a defect.';

-- ─── company_lanes: Stage 5 trade geography ───

create table if not exists company_lanes (
  id            bigint generated always as identity primary key,
  tenant_id     uuid not null references tenants(id),
  company_id    uuid not null references companies(id),
  loads         jsonb not null default '[]'::jsonb,
  discharges    jsonb not null default '[]'::jsonb,
  ua_activity   jsonb,
  basis         text not null check (basis in ('ais_history','port_of_domicile','web_claim')),
  vessels_sampled smallint,
  confidence    text not null check (confidence in ('high','medium','low')),
  as_of         timestamptz not null,
  evidence_urls jsonb not null default '[]'::jsonb,
  created_at    timestamptz not null default now(),
  unique (tenant_id, company_id, basis)
);

comment on table company_lanes is 'Stage 5. basis records HOW the lane was derived and is the honesty column: ais_history (owner/operator, vessel_history port calls classified into the ais_recheck.py port circles) > port_of_domicile (agents, bunker suppliers — their port, no AIS spend) > web_claim (charterers/cargo owners have no fleet, so lanes come from line-up mentions and trade press; always confidence=low). Mixing the three into one number is how a lane map starts lying.';
comment on column company_lanes.ua_activity is '{called: bool, last_seen: date, ports: []}. A vessel that called Reni in the last 12 months is a different conversation opener — kept as its own field because it drives outreach copy, not just analytics.';
comment on column company_lanes.vessels_sampled is 'Cap is 5 vessels per company (enough to establish pattern, saves credits). Recorded so a lane built on 2 ships is not read as a whole-fleet pattern.';

alter table company_lanes enable row level security;
drop policy if exists tenant_read on company_lanes;
create policy tenant_read on company_lanes for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on company_lanes from anon, authenticated;

-- ─── enrichment_rejects: the verification gate's audit trail ───

create table if not exists enrichment_rejects (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null references tenants(id),
  company_id  uuid references companies(id),
  stage       smallint not null,
  candidate   jsonb not null,
  reason      text not null,
  created_at  timestamptz not null default now()
);

comment on table enrichment_rejects is 'X16.2a verification gate: every extracted IMO goes through the Datalastic vessel record and is accepted only if the returned owner/manager fuzzy-matches the company or a known alias. Rejects are LOGGED WITH REASON, never silently dropped — a silent drop is indistinguishable from a company having no fleet, and that difference is the whole signal.';

alter table enrichment_rejects enable row level security;
drop policy if exists tenant_read on enrichment_rejects;
create policy tenant_read on enrichment_rejects for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on enrichment_rejects from anon, authenticated;

notify pgrst, 'reload schema';
