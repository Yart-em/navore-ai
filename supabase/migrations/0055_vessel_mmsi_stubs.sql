-- 0055: the MMSI identity lane, safely — vessel_mmsi_stubs.
--
-- WHY A TABLE, NOT `imo NULL` ON vessels: X13.2's MMSI-only vessels cannot
-- exist under `vessels.imo bigint primary key` — every stub insert was a
-- 23502 violation (round-1 CRITICAL). The spec-faithful fix (drop the PK,
-- re-add UNIQUE(imo) allowing multiple NULLs) requires CASCADE-dropping and
-- recreating all 12 foreign keys that reference vessels(imo) — blind, on a
-- production table, in a hand-pasted apply file. This table delivers every
-- X13.2 behavior — an MMSI-keyed identity lane with a PERMANENT
-- identity_confidence flag (MMSI is reassignable: a claim, never proof),
-- merge-queue posture on collisions, and a sanctions lane that can never
-- silently clear — with zero risk to existing structures. When the
-- imo-null-capable registry is actually wanted, it ships as its own
-- migration with the FK recreation verified against a live database.

create table if not exists vessel_mmsi_stubs (
  mmsi                bigint primary key,
  name                text,
  dwt                 integer,
  vessel_class        text,                 -- never guessed from AIS type text; null until the registry lane knows
  identity_confidence text not null default 'ais_discovered',
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

alter table vessel_mmsi_stubs enable row level security;

-- Read like the shared registry (vessels has read_all): authenticated reads,
-- service-role writes (the sweep).
drop policy if exists read_all on vessel_mmsi_stubs;
create policy read_all on vessel_mmsi_stubs for select using (auth.role() = 'authenticated');

comment on table vessel_mmsi_stubs is
  'X13.2: MMSI-only identities (barges/river vessels with no IMO). MMSI is reassignable — every row is an identity CLAIM, never proof; identity_confidence carries the strongest basis seen (ais_discovered < inbox_corroborated). Kept out of vessels because imo is its PK and 12 FKs reference it; see the header for the migration that would change that.';
