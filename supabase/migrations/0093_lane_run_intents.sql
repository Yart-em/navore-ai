-- 0093 — X42.33(f): ONE TRIGGER = ONE RUN — the atomic run-intent.
--
-- Two by-design triggers collide (the register→sweep→lane chain and a manual
-- lane_trigger): pacing lived only in MCP dispatch, read-then-run, raceable —
-- the Mundra run registered TWICE, 13 s apart. The lane itself now claims an
-- intent row under this UNIQUE index BEFORE any work; the loser gets the
-- refusal envelope regardless of entry door (the ingest-dedup pattern from
-- store.ts applied to runs). The window matches the dispatch pacing
-- (PACE_TONNAGE_LANE_MS = 10 min): one claim per order per 10-minute bucket.

create table if not exists lane_run_intents (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null,
  cargo_order_id uuid not null,
  window_start   timestamptz not null,   -- the 10-minute bucket floor(now)
  created_at     timestamptz not null default now(),
  unique (cargo_order_id, window_start)
);

comment on table lane_run_intents is 'X42.33(f): the atomic run-intent — the tonnage lane claims (cargo_order_id, 10-min window) before any work; a second trigger in the window gets the refusal envelope. Rows are the audit of who asked.';

alter table lane_run_intents enable row level security;
drop policy if exists read_all on lane_run_intents;
create policy read_all on lane_run_intents for select using (auth.role() = 'authenticated');
-- the ratchet: tenant JWTs READ; writes go through the service-role client only
revoke insert, update, delete on lane_run_intents from anon, authenticated;

-- the audit-by-age trail stays bounded: buckets older than a week are dead weight
-- (the unique index only needs to cover live pacing windows)
