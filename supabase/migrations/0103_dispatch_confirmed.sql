-- 0103 — X46.1(d): the dispatch ack lands on the intent row. A handoff is
-- recorded BEFORE firing (X44.13); this column is stamped when the downstream
-- ACK is platform-held (after()) — the watchdog then tells "never fired"
-- (refire at 2 min) from "successor started, then died" (16-min stall).

alter table lane_run_intents add column if not exists dispatch_confirmed_at timestamptz;
comment on column lane_run_intents.dispatch_confirmed_at is 'X46.1(d): set when the phase dispatch is confirmed platform-held. NULL past 2 min with a next_phase set = the dispatch was never fired — chain-watch refires fast.';
