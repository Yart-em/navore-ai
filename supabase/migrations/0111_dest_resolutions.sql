-- 0110 — dest_resolutions: the X46.3 PERMANENT destination-classification
-- cache. The behavioral step's fuzzy AIS destinations ("NOVOROSIYSK", "EG
-- DAM", "GIB FOR ORDERS") resolve through a fixed waterfall — artifact →
-- range grammar → open-marker dictionary → gazetteer — and ONLY the residue
-- spends a model call (batched, schema-forced, gazetteer-verified). That
-- verdict is bought once, ever, and shared by every tenant and every run:
-- the sea_route_cache pattern (0100) for call PURPOSE instead of distance.
--
-- normalized_text is the cache key (lowercase, punctuation-collapsed). code
-- is the gazetteer-VERIFIED UN/LOCODE — a model-returned code that is not in
-- ports never lands here as an identity (the rejection verdict does, purpose
-- 'unknown', so the same hallucination is never re-bought). resolved_by is
-- the provenance: 'model' today; desk curations may land tomorrow.

create table if not exists dest_resolutions (
  normalized_text text primary key,      -- normalizeDestText(): lowercase, [^a-z0-9]+ → space
  code        text,                      -- UN/LOCODE, gazetteer-verified before write; null = no port (open marker / unknown)
  lat         double precision,          -- denormalized from ports.geo at write time — the read paths coordinate-snap
  lon         double precision,
  purpose     text not null,             -- discharge_or_loading | bunkering | waypoint_transit | orders_open | unknown
  reason      text,                      -- the model's one-line reading (or the rejection note)
  resolved_by text not null default 'model',
  model_id    text,                      -- the SERVED model id, never the requested one
  created_at  timestamptz not null default now()
);

comment on table dest_resolutions is 'X46.3: batched-LLM AIS-destination classifications, permanent. Keyed by normalized text; consulted on the read path (the behavioral lane, dest-capture); the batch fires only for cache misses, and only from the enrich phase / pool fallback (price never calls a model, X44.13b).';

alter table dest_resolutions enable row level security;
drop policy if exists read_all on dest_resolutions;
create policy read_all on dest_resolutions for select using (auth.role() = 'authenticated');

-- platform-shared reference data: every tenant reads the bought answers, only
-- the service role writes them (the rls-lint ratchet)
revoke insert, update, delete on dest_resolutions from anon, authenticated;
