-- 0005: anonymizer idempotency — link shared-plane observations back to their
-- source evidence row so re-runs never double-publish.

alter table market_observations add column if not exists source_evidence_id uuid;
create unique index if not exists mo_source_evidence_uidx
  on market_observations (source_evidence_id) where source_evidence_id is not null;
