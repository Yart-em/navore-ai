-- 0109: X46.9 — the signature-mining pass.
--
-- The mail miner sets messages.mined_at (22,453 rows live) but reads only the
-- ENVELOPE: every contact it produces is a role address, while the name,
-- direct line and mobile sit in the SIGNATURE block of bodies stored in R2
-- (raw_ref), never parsed. The signature pass reads those bodies and writes
-- person-level contacts with source='signature_mining'.
--
-- mine_signature_at is the pass's OWN processed marker (the X42.10 doctrine:
-- each lane owns its marker — extraction = processed_at, mining = mined_at,
-- signature mining = mine_signature_at). A message's signature yields its
-- contacts ONCE; a re-run is idempotent by this marker plus channel dedupe.

alter table messages add column if not exists mine_signature_at timestamptz;
comment on column messages.mine_signature_at is 'X46.9: the SIGNATURE-MINING lane''s processed marker. NULL + mined_at NOT NULL + raw_ref NOT NULL = the backlog the signature-mine worker drains.';

-- the backlog scan: tenant + mined + raw present + not yet signature-mined, arrival order
create index if not exists messages_signature_mine_idx
  on messages (tenant_id, created_at)
  where mined_at is not null and mine_signature_at is null and raw_ref is not null;

-- ─── signature_mine_runs: the claim registry (the extraction_runs pattern) ───
-- A claimed message is being (or has been) processed — cron and manual POST
-- cannot double-process it. No tenant_id (parity with extraction_runs): the
-- message id is the key and the service-role client is the only writer.
create table if not exists signature_mine_runs (
  message_id       uuid primary key,
  started_at       timestamptz not null default now(),
  completed_at     timestamptz,
  contacts_written integer
);
comment on table signature_mine_runs is 'X46.9: per-message claim rows for the signature-mining pass (the extraction_runs pattern — an incomplete row past the stale horizon is reclaimed, a completed one is never reprocessed).';

alter table signature_mine_runs enable row level security;  -- service-role only (parity with extraction_runs)

notify pgrst, 'reload schema';
