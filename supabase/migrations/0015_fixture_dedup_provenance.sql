-- 0015: fixture dedup hardening + detector provenance (bounty-round findings).
--
-- The 0008 partial unique index keyed on the RAW detected_vessel->>'name'
-- (its own comment claimed normalized) and on nullable fixed_on/thread_ref —
-- NULLs are distinct in Postgres unique indexes, so the same fixture could
-- insert twice. Key on the normalized name and coalesce the nullables.
--
-- fixtures also carried no model provenance, breaking the 'every persisted
-- row is version-stamped' invariant — detection precision could not be
-- attributed to a model. Stamp both going forward.

drop index if exists fixtures_llm_dedup_uidx;
create unique index if not exists fixtures_llm_dedup_uidx
  on fixtures (
    tenant_id,
    coalesce(thread_ref, ''),
    (detected_vessel->>'normalized'),
    coalesce(fixed_on, '1970-01-01'::date)
  )
  where detection_source = 'llm_detected';

alter table fixtures add column if not exists model_id text;
alter table fixtures add column if not exists detector_version text;
