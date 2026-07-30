-- 0070: X30/X32 — the vessel⇄contact graph, suppression, and the access ledger.
--
-- Amendment A3's core tables:
--   1. vessel_contacts (X30.1): "contact X can offer vessel Y" — today that
--      link exists only as a query-time derivation (mailbox-xref) and is never
--      persisted. With X29.2 provenance on the row (speaker, artifact_kind).
--   2. contact_suppression (X30.2/X27.3): deterministic, permanent until
--      manually cleared — consulted at INGEST, before any model call, so a
--      blacklisted counterparty costs nothing. Also the home for hard-bounce
--      and dead-number facts.
--   3. The access ledger (X32): access_routes carries the SHAPE of the access
--      across the plane (imo, access_kind, contributor_hash, embargo) — never
--      a desk, contact, or company name. access_intro_requests + the
--      service-role holder side table broker the explicit-consent
--      introduction (X32.3): declining is silent.

-- ─── X30.1 vessel_contacts ───
create table if not exists vessel_contacts (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants(id),
  desk_id          uuid references desks(id),
  imo              bigint,                    -- resolved when possible; name-only sightings stay name-keyed
  vessel_name      text,
  vessel_key       text generated always as (coalesce(imo::text, 'name:' || lower(btrim(coalesce(vessel_name, 'unknown'))))) stored, -- btrim: 0071 — the JS mirror trims, so must the column
  contact_id       uuid references contacts(id),
  company_id       uuid references companies(id),
  relation         text not null check (relation in ('owns','operates','brokers','seeks_cargo_for','mentioned')),
  access_kind      text not null check (access_kind in ('direct_owner','via_broker','registry_only')),
  evidence_source  text not null check (evidence_source in ('desk_chat','desk_email','attachment','registry','web_resolution','user_supplied')),
  first_seen_at    timestamptz not null,
  last_seen_at     timestamptz not null,
  n_observations   integer not null default 1,
  source_message_id uuid,                     -- no FK: messages is partitioned (like evidence.source_message_id)
  speaker          text,                      -- X29.2: tonnage is attributed only from messages the counterparty SENT
  artifact_kind    text,                      -- tonnage_circular | cargo_order | ... — a ship in a cargo order is a target, not inventory
  unique (tenant_id, vessel_key, contact_id, relation)
);

comment on table vessel_contacts is 'X30.1/X30.3: the living graph of what the desk can reach — updated by every new message on a non-suppressed thread (fresh position, dates, cargo, rate), never a one-off harvest. access_kind drives X32: direct_owner = the desk holds the owner/manager; via_broker = reaches the vessel through an intermediary; registry_only = a name, never a route (X32.4).';
comment on column vessel_contacts.relation is 'X29.2: owns | operates | brokers | seeks_cargo_for | mentioned. A vessel named in a CARGO ORDER is seeks_cargo_for/mentioned — a target, not inventory.';
comment on column vessel_contacts.evidence_source is 'desk_chat | desk_email | attachment | registry | web_resolution | user_supplied (X29.6: user-supplied outranks the registry).';

create index if not exists vessel_contacts_tenant_idx on vessel_contacts (tenant_id, last_seen_at desc);
create index if not exists vessel_contacts_imo_idx on vessel_contacts (tenant_id, imo) where imo is not null;
create index if not exists vessel_contacts_contact_idx on vessel_contacts (contact_id) where contact_id is not null;

alter table vessel_contacts enable row level security;
drop policy if exists tenant_read on vessel_contacts;
create policy tenant_read on vessel_contacts for select
  using (tenant_id = current_tenant_id());
revoke insert, update, delete on vessel_contacts from anon, authenticated;

-- ─── X30.2 contact_suppression ───create table if not exists contact_suppression (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  channel_id   text not null,                 -- email address or chat handle, normalized lowercase
  scope        text not null check (scope in ('contact','domain')),
  reason       text not null,
  decided_by   text not null check (decided_by in ('model','human')),
  decided_at   timestamptz not null default now(),
  evidence_ref text,                          -- the message/sample the decision quotes
  cleared_at   timestamptz,                   -- only a HUMAN clears (X27.3: permanent until manually cleared)
  unique (tenant_id, channel_id, scope)
);

comment on table contact_suppression is 'X27.3/X30.2: deterministic and permanent until manually cleared — consulted at ingest BEFORE triage, so a blacklisted counterparty costs nothing. Only obviously-unrelated counterparties are added: a false blacklist is unrecoverable, a false keep costs one cheap classification. Also the home for hard-bounce and dead-number facts (a WhatsApp 422 is the only signal a researched mobile is dead).';

create index if not exists contact_suppression_lookup on contact_suppression (tenant_id, channel_id) where cleared_at is null;

-- ─── A3 plumbing: the sender on the message, and the mining cursor ───
-- Stamped at ingest from the normalized event (X33.4's from_attendee fix
-- makes it reliable) — suppression, mining and the vessel⇄contact graph all
-- attribute by sender, and none of them should need the R2 raw to do it.
alter table messages add column if not exists sender text;
create index if not exists messages_sender_idx on messages (tenant_id, sender) where sender is not null;

-- Per-tenant mining cursor: messages at-or-before mined_before have been
-- cascade-classified (X27/X28). The pass advances the cursor, never per-row.
create table if not exists mining_cursor (
  tenant_id    uuid primary key references tenants(id),
  mined_before timestamptz not null,
  graphed_before timestamptz,                 -- X30.3: the graph pass's own watermark (evidence.extracted_at)
  updated_at   timestamptz not null default now()
);
comment on table mining_cursor is 'X34.1: the historical-mining watermark per tenant — where the X28 cascade and the X27 two-day rule have reached.';

alter table mining_cursor enable row level security;
drop policy if exists tenant_read on mining_cursor;
create policy tenant_read on mining_cursor for select
  using (tenant_id = current_tenant_id());
revoke insert, update, delete on mining_cursor from anon, authenticated;

alter table contact_suppression enable row level security;
drop policy if exists tenant_read on contact_suppression;
create policy tenant_read on contact_suppression for select
  using (tenant_id = current_tenant_id());
revoke insert, update, delete on contact_suppression from anon, authenticated;

-- ─── X29: the role set + the capability flag + the tier ───
alter table companies add column if not exists can_supply_tonnage boolean;
comment on column companies.can_supply_tonnage is 'X29.1: the point of resolution. A cargo broker who names forty ships can supply none — a counterparty with zero tonnage circulars in their OWN outbound is never a source of ships. NULL = not yet resolved (never confused with false).';
comment on column companies.role is 'X29: shipowner | operator | owners_broker | charterer | cargo_broker | trader | agent | snp_broker | not_maritime — classified on intent over their WHOLE history (X29.3: an owner hunting a stem is still an owner), evidence on relationship_notes.derivation.';

alter table contacts add column if not exists confirmation_tier text;
comment on column contacts.confirmation_tier is 'X29.6: user_supplied outranks registry_confirmed and SUPERSEDES registry-derived operators — the desk''s own contact was right when the registry named the wrong one. NULL = untiered.';

alter table relationship_notes add column if not exists derivation jsonb;
comment on column relationship_notes.derivation is 'X29: the evidence the role/capability resolution stands on — {role, can_supply_tonnage, evidence, sample_size, model_id, decided_at}. The verdict is always quotable.';

-- ─── X32.2 access_routes (the shared plane) ───
create table if not exists access_routes (
  id               uuid primary key default gen_random_uuid(),
  imo              bigint not null,
  access_kind      text not null check (access_kind in ('direct_owner','via_broker')),  -- registry_only is NEVER published (X32.4)
  contributor_hash bytea not null,             -- \x<sha256(tenant_id:salt)> — the existing market_contributions mechanism
  heard_at         timestamptz not null,       -- first proven contact
  last_seen_at     timestamptz not null,       -- X32.5: reachability decays; the route is published WITH its age
  release_at       timestamptz not null,       -- the embargo quartet, relationship class (12h)
  unique (imo, contributor_hash)
);

comment on table access_routes is 'X32.2: what crosses the plane — the SHAPE of access, never its identity. A row says "a direct owner contact exists in the network" or "a broker in the network can introduce you" — no desk name, no contact name, no company name. registry_only is not access and is never here (X32.4).';

create index if not exists access_routes_imo_idx on access_routes (imo, release_at);

alter table access_routes enable row level security;
drop policy if exists released_read on access_routes;
create policy released_read on access_routes for select
  to authenticated
  using (release_at <= now());
revoke insert, update, delete on access_routes from anon, authenticated;

-- ─── X32.3 access_intro_requests + the holder side table ───
create table if not exists access_intro_requests (
  id                  uuid primary key default gen_random_uuid(),
  access_route_id     uuid not null references access_routes(id),
  requester_tenant_id uuid not null references tenants(id),
  state               text not null default 'pending' check (state in ('pending','accepted','closed_unavailable')),
  revealed            jsonb,                    -- on accept ONLY: the minimal intro {contact_name, channel, address} written by service role
  created_at          timestamptz not null default now(),
  decided_at          timestamptz
);

comment on table access_intro_requests is 'X32.3: the introduction is brokered by the system, consent is explicit. Declining is SILENT — the requester sees closed_unavailable, never who declined. The holder''s identity lives only in the service-role side table.';

-- one pending ask per (route, requester) — the code-level check raced (bounty #7)
create unique index if not exists access_intro_pending_uidx
  on access_intro_requests (access_route_id, requester_tenant_id) where state = 'pending';

create table if not exists access_intro_holders (
  intro_id          uuid primary key references access_intro_requests(id),
  holder_tenant_id  uuid not null references tenants(id)
);
comment on table access_intro_holders is 'X32.3: the ONLY place the holding desk''s identity exists for an intro. No tenant read path — reversing the contributor hash is impossible by design, so the link lives here, service-role only.';

alter table access_intro_requests enable row level security;
drop policy if exists requester_read on access_intro_requests;
create policy requester_read on access_intro_requests for select
  using (requester_tenant_id = current_tenant_id());
revoke insert, update, delete on access_intro_requests from anon, authenticated;

alter table access_intro_holders enable row level security;
revoke select, insert, update, delete on access_intro_holders from anon, authenticated;

notify pgrst, 'reload schema';
