-- 0082: X40.12 — vessel_ownership gains X39.2 provenance for web-resolved
-- operators: source_tier ('registry' from the add-on, 'web_resolution' from
-- the 0b/0c ladder) and as_of (the date the claim was TRUE — the resolution
-- date for web rows). An operator resolved today must be free tomorrow —
-- with its tier and age attached.

alter table vessel_ownership add column if not exists source_tier text;
comment on column vessel_ownership.source_tier is 'X39.2: registry (the ownership add-on) > web_resolution (the 0b/0c ladder, Perplexity+verify). Name-string inference is a banned write path.';

alter table vessel_ownership add column if not exists as_of timestamptz;
comment on column vessel_ownership.as_of is 'X39.2 freshness: registry rows carry the vendor fetch (fetched_at); web-resolved rows carry the resolution date. A stale claim outranks nothing that spoke last week.';

-- backfill the existing rows' tier from their source
update vessel_ownership set source_tier = 'registry', as_of = fetched_at where source_tier is null and source = 'datalastic_ownership_addon';

notify pgrst, 'reload schema';
