-- 0108: X46.6(c) — the K3-exhaustion resumption token.
--
-- When the K3 backbone ladder exhausts, the enrichment lane used to DISCARD
-- the batch's found people ("backbone ladder exhausted — nothing ingested",
-- 2026-08-11: 10 already-found people dropped; the identical input
-- adjudicated fine 2 minutes later). The vendor-pending resume
-- (resume_batch_id) cannot cover this case: vendor_batch_id is null when
-- nothing was ever submitted.
--
-- people_batch persists the whole found set — person, gate verdicts, screen,
-- vendor answer — on the k3_pending batch row; a resume re-runs ADJUDICATION
-- ONLY over the same set: no re-discovery, no vendor re-spend.
--
-- No new table: adjudication_batches already carries tenant_read RLS and the
-- DML revoke (0078). A column add changes neither.

alter table adjudication_batches add column if not exists people_batch jsonb;
comment on column adjudication_batches.people_batch is 'X46.6(c): the persisted found-people set of a k3_pending batch — {version, saved_at, reason, records: [{person, qi, det, det2, screen, screen_error, vendor}]}. Resume via the enrich-contacts route''s resume_people_batch_id; the guarded state flip (k3_pending → resume_claimed) makes the resume exactly-once.';

-- the resume scan: find a tenant's pending people batches without a table walk
create index if not exists adjudication_batches_k3_pending_idx
  on adjudication_batches (tenant_id, created_at desc)
  where state = 'k3_pending';

notify pgrst, 'reload schema';
