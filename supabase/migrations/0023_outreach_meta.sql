-- 0023: outreach_log.meta — the proposed draft rides on the row (the send
-- worker sends what was proposed, never a template), and the provider message
-- id for never-double-send idempotency lives there too.
alter table outreach_log add column if not exists meta jsonb;
