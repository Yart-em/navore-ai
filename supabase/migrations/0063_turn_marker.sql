-- 0063: chat_threads.turn_marker — the server-side pending-turn marker
-- (X20.1, the reload-orphan incident). The "assembling" state was
-- client-local: a reload lost sight of an in-flight turn even though the
-- detached worker runs to completion and persists the reply. The worker
-- writes {status:"running", started_at} when a turn begins and
-- {status:"done"|"failed", finished_at} in a finally; a reloaded client
-- renders "answer in progress" from the thread's own state, and a marker
-- older than the 300 s ceiling renders the stale-failure honesty line.

alter table chat_threads add column if not exists turn_marker jsonb;

comment on column chat_threads.turn_marker is 'X20.1: {status: running|done|failed, started_at, finished_at?} — written by /api/workers/chat-turn around the detached turn, cleared on completion. Read by the history endpoint; stale (>300 s) renders "may have failed — memory work saved; re-ask to retry".';

notify pgrst, 'reload schema';
