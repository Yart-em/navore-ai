-- 0081: X30.4 — the zombie repair (one-off, idempotent).
--
-- 24 production messages (and however many since) have extraction_runs with
-- completed_at set but messages.processed_at never written — they wedge the
-- head of the oldest-first scan (`scanned:20, claimed:0` every hour since
-- 2026-08-04 14:23) and the backlog behind them never reads. The claim-path
-- fix (extract.ts) stops new ones; this repairs the existing ones.
-- Idempotent by the IS NULL guard; safe to re-run.

update messages m
set processed_at = r.completed_at
from extraction_runs r
where r.message_id = m.id
  and r.completed_at is not null
  and m.processed_at is null;

-- report what was repaired
do $$
declare n int;
begin
  select count(*) into n from extraction_runs r join messages m on m.id = r.message_id
    where r.completed_at is not null and m.processed_at is null;
  if n > 0 then raise warning 'X30.4: % zombie row(s) remain — the repair did not cover them; investigate manually', n;
  else raise notice 'X30.4 zombie repair complete: no completed run has an unprocessed message';
  end if;
end $$;
