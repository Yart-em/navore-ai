-- 0065: stage_outcomes kind — turn_usage joins the ledger (X21.7).
-- 0010's CHECK pins kind to seven values; the X21.7 billed-token ledger
-- writes turn_usage per turn and would die on it silently (23514 caught
-- as a warning every turn — the budget ledger empty forever).

alter table stage_outcomes drop constraint if exists stage_outcomes_kind_ck;
alter table stage_outcomes add constraint stage_outcomes_kind_ck
  check (kind in ('retrieval_plan','context_pack','engine_run','candidate_set','leverage_read','strategy','draft','turn_usage'));

notify pgrst, 'reload schema';
