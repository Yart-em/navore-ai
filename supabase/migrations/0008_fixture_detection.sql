-- 0008: fixture-detection worker (HANDOFF §6.4, SOW F7 ground-truth loop)
-- LLM pass over fixture_report threads → fixtures rows with detection_source
-- 'llm_detected', confidence-gated, idempotent, auditable.

-- Batch claiming, mirroring extraction_runs (cron + manual POST can collide):
create table if not exists fixture_detection_runs (
  message_id     uuid primary key,
  started_at     timestamptz not null default now(),
  completed_at   timestamptz,
  fixtures_found integer
);
alter table fixture_detection_runs enable row level security;  -- service-role only

-- The detected vessel identity as the LLM claimed it. imo stays a hard link to
-- the registry and is only set by deterministic resolution; this jsonb keeps
-- the raw claim (name/dwt) visible for the dispute lane and the weekly audit.
alter table fixtures add column if not exists detected_vessel jsonb;

-- Idempotency for re-runs: one llm_detected fixture per thread+vessel+date.
-- vessel key is the normalized name inside detected_vessel (always present),
-- so the index works whether or not an imo link was found.
create unique index if not exists fixtures_llm_dedup_uidx
  on fixtures (tenant_id, thread_ref, ((detected_vessel->>'name')), fixed_on)
  where detection_source = 'llm_detected';
