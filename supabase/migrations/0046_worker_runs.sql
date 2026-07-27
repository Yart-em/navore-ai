-- 0046: worker_runs — one row per cron invocation (Market-Execution-SOW X11.2;
-- session `kimi`, 2026-07-27). (Numbered 0045 in first draft; `ui` landed
-- 0045_platform_operators concurrently — same race they predicted in the X11
-- distribution map.)
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY THIS TABLE
-- ─────────────────────────────────────────────────────────────────────────
-- Every cron worker already builds a `stats` object (rows claimed/processed/
-- failed, error tail) and then THROWS IT AWAY — it goes to the route JSON and
-- the Vercel function log, neither of which anything reads. The two highest-
-- value operational alarms are impossible without a persisted heartbeat:
--
--   worker_silent — no heartbeat within 2× the cron interval (a dead cron is
--                   data silently aging; nothing pages today)
--   worker_dry    — heartbeat with 0 rows processed while its queue was
--                   non-empty (the classic silent failure: the worker ran,
--                   did nothing, and reported "ok")
--
-- This is the substrate the X11.4 detectors and the Pipeline-health tab read.
-- Writers are the cron workers themselves (service role); the only reader is
-- the /ops gate (service role). No tenant RLS: there is no tenant dimension —
-- enable RLS with NO policies so anon/authenticated get deny-by-default.
--
-- ─────────────────────────────────────────────────────────────────────────
-- COLUMN NOTES (deviations from the SOW sketch, both additive)
-- ─────────────────────────────────────────────────────────────────────────
--   ok        — distinguishes "ran clean, processed zero" (worker_dry
--               candidate) from "threw mid-run" (its own incident class).
--               Without it a crash and a dry run are indistinguishable.
--   stats     — the worker's full stats object, verbatim. The typed columns
--               serve the detectors; this serves the Pipeline-health tab's
--               error tail and postmortems. Stats shapes differ per worker
--               (BatchStats vs WatchStats vs SanctionsStats); a jsonb copy
--               means no information is lost to a normalisation that was
--               never the worker's contract.
--   cursor_*  — RESERVED, currently always null: no worker's stats object
--               exposes its cursor value today (release's cursor_advanced is
--               a count, not a cursor). Release-cursor LAG (oldest unreleased
--               row past embargo) is computed by the X11.4 detector from the
--               market tables directly, not from here. The columns exist so
--               a future stats shape can fill them without a migration.

create table if not exists worker_runs (
  id             bigint generated always as identity primary key,
  worker         text not null,                -- cron path stem, e.g. 'extract'
  started_at     timestamptz not null,
  finished_at    timestamptz not null,
  ok             boolean not null,
  rows_claimed   integer,                      -- null = worker has no claim queue
  rows_processed integer,
  rows_failed    integer,
  errors         jsonb not null default '[]',  -- string[]; the run's own error tail
  cursor_before  text,
  cursor_after   text,
  stats          jsonb,                        -- full stats object, verbatim
  created_at     timestamptz not null default now()
);

-- The detectors' and the tab's access pattern: latest N runs per worker.
create index if not exists worker_runs_worker_started_idx on worker_runs (worker, started_at desc);
-- The "did anything run at all" sweep (worker_silent across the fleet).
create index if not exists worker_runs_started_idx on worker_runs (started_at desc);

alter table worker_runs enable row level security;
-- No policies: anon/authenticated are denied everything. Service role bypasses
-- RLS by construction, which is exactly the two callers (cron workers write,
-- the /ops gate reads). Belt to RLS's braces — the repo idiom for a
-- service-role-only table (0045:73): if RLS is ever disabled or a blanket
-- re-grant lands on `public`, the revoke still holds.
revoke all on worker_runs from anon, authenticated;

comment on table worker_runs is
  'X11.2: one heartbeat row per cron invocation — the persisted form of the stats objects the workers already build. Substrate for worker_silent / worker_dry anomaly detection and the /ops Pipeline-health tab. Written by workers (service role), read by the /ops gate (service role); deny-by-default for everyone else.';
