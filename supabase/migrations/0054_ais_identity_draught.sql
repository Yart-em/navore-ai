-- 0054: X13/X14 data plane — MMSI identity, summer draft, AIS draught.
--
-- X13.2: many barges and river vessels have NO IMO. The registry gets an
-- MMSI-keyed identity lane: `identity_kind` says which key the row is keyed
-- by, and MMSI-only rows carry a PERMANENT `identity_confidence` flag —
-- MMSI is reassignable, so it is an identity CLAIM, never proof. The index
-- is deliberately NOT unique: MMSI reuse is real, and collisions go to the
-- human merge queue rather than being schema-forbidden.
--
-- X14.2: ballast inference needs draught per fix and a summer-draft
-- reference per vessel. `summer_draft_m` is nullable BY DESIGN: no
-- reference → the ratio is null, never guessed (the SOW's own caveat).
-- `vessel_positions.draught_m` is what the AIS feed reports (crew-set and
-- sticky — consumers read `observed_at` for its age).

alter table vessels add column if not exists mmsi bigint;
alter table vessels add column if not exists identity_kind text not null default 'imo';
alter table vessels add column if not exists identity_confidence text;
alter table vessels add column if not exists summer_draft_m numeric(5,2);

alter table vessel_positions add column if not exists draught_m numeric(5,2);

create index if not exists vessels_mmsi_idx on vessels (mmsi) where mmsi is not null;

comment on column vessels.identity_kind is 'imo | mmsi — which key this registry row is keyed by (X13.2). IMO stays the deterministic primary; MMSI-only rows are small-tonnage vessels with no IMO.';
comment on column vessels.identity_confidence is 'MMSI-only rows: permanent flag (e.g. ais_discovered | inbox_corroborated) — MMSI is reassignable, so it is an identity CLAIM, never proof. Surfaced, never hidden.';
comment on column vessels.summer_draft_m is 'Reference summer draft for ballast_ratio (X14.2). NULL = ratio never computed, never guessed.';
comment on column vessel_positions.draught_m is 'AIS-reported draught at fix time (crew-set, sticky). Consumers compare against observed_at, not against now().';

-- 0051's doctrine: a migration that adds a column the REST layer is asked
-- for says so — the schema cache serves PGRST204 until it reloads, and the
-- AIS worker writes draught_m on every fix.
notify pgrst, 'reload schema';
