-- 0084: X30.3-followup — the graph writer's resumable cursor + the gate-claim repair.
--
-- (1) graph-update starved on 10/10 consecutive FUNCTION_INVOCATION_TIMEOUTs
--     (copilot, 2026-08-05): the watermark advanced only at completion, so
--     every timeout restarted the same batch from the same mark. The writer
--     now paginates (extracted_at, id) and persists the cursor PER PAGE —
--     this column is the id half of the keyset.
-- (2) 336 open extraction_runs: claims whose messages are already processed
--     (the X28.5 gate marks rows without touching claims, and the pre-gate
--     zombie class) never complete. Terminal completion, same shape as the
--     quarantine path. Claims on gate-HELD messages stay open BY DESIGN —
--     the stale-reclaim fires correctly once the sender is blessed.

alter table mining_cursor add column if not exists graphed_last_id uuid;
comment on column mining_cursor.graphed_last_id is 'X30.3-followup: the id half of the graph keyset (graphed_before, graphed_last_id) — a hard-killed run resumes exactly, no tie lost, no row processed twice.';

update extraction_runs er
set completed_at = now(), evidence_count = 0
where er.completed_at is null
  and exists (select 1 from messages m where m.id = er.message_id and m.processed_at is not null);

notify pgrst, 'reload schema';
