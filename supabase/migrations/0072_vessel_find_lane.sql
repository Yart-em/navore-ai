-- 0072: name → IMO registry growth (closes the X30.4 gap).
--
-- Until now vessel_aliases rows with imo = null were a dead end: the resolver
-- wrote them when the local registry had no match, and nothing ever went and
-- looked the vessel up. The registry could only grow from an AIS sweep (a ship
-- broadcasting inside a watched basin) or a paid ownership record, so a vessel
-- named in an email while trading anywhere else stayed unresolved forever —
-- and, because vesselKey() needs an IMO or a DWT band, never reached the
-- market plane either.
--
-- The vessel_find lane resolves them against the vendor registry by name +
-- deadweight. These columns record the attempt so a permanent miss is never
-- re-bought (vessel_find bills 1 credit PER VESSEL FOUND), and so a human
-- opening the merge queue sees what was considered rather than a bare null.

alter table vessel_aliases add column if not exists find_attempted_at timestamptz;
alter table vessel_aliases add column if not exists find_note text;
alter table vessel_aliases add column if not exists find_candidates jsonb;
alter table vessel_aliases add column if not exists find_attempts smallint not null default 0;
alter table vessel_aliases add column if not exists find_verified_by text;

comment on column vessel_aliases.find_attempted_at is
  'When the vessel_find lane last tried to resolve this name. NULL = never tried (the worker''s queue). X35.0 (the Datalastic plan is unlimited): a miss is a BACKOFF, not a tombstone — retried after 7 days, then 30, so the queue keeps draining as the vendor''s own registry grows. A VENDOR ERROR leaves it null for immediate retry.';
comment on column vessel_aliases.find_attempts is
  'How many completed attempts (misses) the lane has made — drives the X35.0 backoff: 1 → 7 days, ≥2 → 30 days.';
comment on column vessel_aliases.find_note is
  'Why the lane merged or refused, in words — e.g. "3 candidates match name and DWT band, arithmetic cannot separate them". Quotable in the merge queue.';
comment on column vessel_aliases.find_candidates is
  'The shortlist that survived the deterministic pass but was not merged. A human sees what was considered; without it a refusal is indistinguishable from never having looked.';
comment on column vessel_aliases.find_verified_by is
  'X35.5: the model id of the post-resolution quality gate that confirmed the merge. No row enters vessels on arithmetic alone — this is the audit handle.';

-- the worker''s queue: unresolved (the X35.0 backoff is a query-time filter —
-- per-row arithmetic does not belong in an index)
create index if not exists vessel_aliases_find_queue
  on vessel_aliases (id) where imo is null;
