-- 0087: X42.11 — the stated-dwt band hint on vessel_aliases.
--
-- IMO-completeness doctrine (Artem, 2026-08-06): every vessel fact
-- extraction MUST upsert a vessel_aliases row — alias creation is part of
-- the extraction contract, not an optional enrichment. The X35 lane's ±15%
-- DWT band corroborates a name against the vendor registry; until now it
-- re-derived the band from evidence payloads per attempt. The hint belongs
-- on the alias itself, written at extraction time, with the other sources
-- (evidence payloads, declared opens) as fallbacks.

alter table vessel_aliases add column if not exists stated_dwt integer;
comment on column vessel_aliases.stated_dwt is 'X42.11: the dwt the desk was TOLD, written at extraction (part of the extraction contract). The X35 lane reads this first for its ±15% band; evidence payloads and declared opens are fallbacks. Never overwritten once set — a first stated hint stands.';

notify pgrst, 'reload schema';
