-- 0059: risk_notes — the typed, dated, URL-linked situation layer (X17.2).
-- A note may ONLY be produced from a whitelisted source (the whitelist is a
-- code path, not a config): Reuters/Bloomberg plus the sector authorities
-- (UKMTO advisories, JWC circulars, EMSA/port-authority notices), desk-
-- extendable. High-impact claims ("port closed", "corridor suspended") carry
-- single_source until a second whitelisted source clears it. Everything here
-- is untrusted content that passed the extraction lane, never model recall.

create table if not exists risk_notes (
  id            bigint generated always as identity primary key,
  area_key      text not null,           -- port code or basin key ("UAREN", "black-sea")
  kind          text not null,           -- port_closed | corridor_status | attack | closure | strike | congestion | insurance | advisory
  summary       text not null,
  source_name   text not null,           -- whitelist member, never "web"
  source_url    text not null,
  published_at  timestamptz not null,    -- the source's own timestamp, never ours
  single_source boolean not null default true,
  fetched_at    timestamptz not null default now()
);

create index if not exists risk_notes_area_idx on risk_notes (area_key, published_at desc);
alter table risk_notes enable row level security;

-- Desk-visible like the rest of the shared intelligence layer (read_all idiom).
drop policy if exists read_all on risk_notes;
create policy read_all on risk_notes for select using (auth.role() = 'authenticated');

comment on table risk_notes is
  'X17.2: whitelisted-source situation notes per port/area. A note may only exist from a whitelisted source — non-whitelisted content can be stored nowhere here. single_source stays true until a second whitelisted source corroborates a high-impact claim.';
