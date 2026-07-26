-- 0019: matching_candidates.created_at — needed by the precision dashboard's
-- window filter (SOW F4 outcome tracking per phase).
alter table matching_candidates add column if not exists created_at timestamptz not null default now();
