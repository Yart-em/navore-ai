-- 0068: stage_outcomes kind — file_ingest (the thread file-drop's processing
-- report: what was screened, what was extracted, where the original lives).

alter table stage_outcomes drop constraint if exists stage_outcomes_kind_ck;
alter table stage_outcomes add constraint stage_outcomes_kind_ck
  check (kind in ('retrieval_plan','context_pack','engine_run','candidate_set','leverage_read','strategy','draft','turn_usage','file_ingest'));

notify pgrst, 'reload schema';
