-- 0064: outreach_log.created_at — the proposal's creation timestamp.
-- The table never had one (0001): proposed/blocked rows are undated, which
-- made every time-windowed read over them (X11.4 outreach_anomaly's rate,
-- the flows funnel's approval stage) impossible without a ghost column.
-- default now() backfills existing rows with apply time — a BOUND, stated
-- in the column comment, never silently a real date.

alter table outreach_log add column if not exists created_at timestamptz not null default now();

comment on column outreach_log.created_at is 'Proposal creation time (0064). Rows predating the migration carry the APPLY time — a lower bound, not the real date.';

notify pgrst, 'reload schema';

-- and its approval timestamp — the flows funnel's stage 7 dated first-class
-- (until now derived from audit_log rows whose tenant_id is NULL).
alter table outreach_log add column if not exists approved_at timestamptz;

comment on column outreach_log.approved_at is 'When the human gate approved this proposal (0064) — the funnel dates stage 7 from this column, not from the tenant-NULL audit rows.';

notify pgrst, 'reload schema';
