-- 0086: X42.10 — arrival-keyed intake, per-lane markers, resolve rotation.
--
-- The backfill visibility defect: mining's intake gated on message DATE
-- (received_at > mining_cursor.mined_before), so a corpus backfilled with
-- true historical dates landed BEHIND the watermark and was never mined
-- (16,194 folder messages; mine-mailbox scanned 2). Worse, mining's
-- idempotence mark wrote messages.processed_at — the EXTRACT lane's intake
-- marker — so anything mining touched became invisible to extraction.
--
-- X42.10 doctrine: cursors that gate INTAKE key on ARRIVAL (created_at);
-- FACT ordering stays on received_at (X42.1). Each lane owns its marker:
-- extraction = processed_at, mining = mined_at.

alter table messages add column if not exists created_at timestamptz not null default now();
comment on column messages.created_at is 'X42.10: ARRIVAL time (ingestion). Intake cursors key on this; received_at stays the fact/truth date. Existing rows read as the migration time — one full idempotent rescan, then exact.';

alter table messages add column if not exists mined_at timestamptz;
comment on column messages.mined_at is 'X42.10: the MINING lane''s own processed marker (was sharing messages.processed_at with extraction — a mined message vanished from the extract scan). NULL = unmined.';

-- the mining intake scan: tenant + unmined, arrival order
create index if not exists messages_unmined_idx
  on messages (tenant_id, created_at)
  where mined_at is null;

-- Mined-but-never-extracted repair: mining's markProcessed wrote the extract
-- lane's marker. Reopen those rows for extraction — a completed extraction
-- claim means extraction DID happen (leave it); the X28.5 gate's terminal
-- marks are excluded (they are deliberately processed, zero-LLM).
update messages m set processed_at = null
where m.processed_at is not null
  and m.direction = 'inbound'
  and not exists (select 1 from extraction_runs er where er.message_id = m.id)
  and coalesce(m.triage_labels->>'gate', '') <> 'x28.5'
  and not coalesce(m.triage_labels->'labels' ? 'suppressed', false);

-- X42.10 twin symptom: counterparty-resolve re-read the SAME 25 unresolved
-- companies every round (no order, no progress marker) — 30 rounds of
-- no_history while 16k rows waited. The attempt stamp rotates the queue:
-- unattempted first, attempted oldest-first, everyone eventually retried.
alter table companies add column if not exists resolve_attempted_at timestamptz;
comment on column companies.resolve_attempted_at is 'X42.10: last counterparty-resolve attempt (any outcome). The candidate scan orders nulls-first then oldest-first — no company starves, every verdict retries as the corpus grows.';

notify pgrst, 'reload schema';
