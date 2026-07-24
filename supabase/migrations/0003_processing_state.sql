-- 0003: Zone 2 processing state on messages
-- processed_at: NULL = pending cold-path processing (scan index is partial)
-- quarantined: injection screen flagged it → human review before any extraction

alter table messages add column if not exists processed_at timestamptz;
alter table messages add column if not exists quarantined boolean not null default false;
create index if not exists messages_pending_idx on messages (received_at) where processed_at is null;
