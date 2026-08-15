-- 0119 — X51: THE LOOP IS THE ARCHITECTURE. The reasoning seat's resolution
-- loop needs two things the schema does not hold, plus one repair.
--
--   1. `resolution_loops` — one row per resolution. It is the loop's DURABLE
--      state (X51.1: "loop state persists per step — resumable after any
--      death, replayable for QA") AND its parked state (X51.2: the wake
--      condition, timer or event, lives here so a wait survives the 300 s
--      platform ceiling and the 15-minute chain deadline alike).
--   2. `loop_steps` — one row per step: the action, its args, the outcome it
--      landed as, the tokens and vendor calls it cost, and the REQUIRED
--      narration line (X51.4). A full transcript replays from these rows
--      alone; nothing about the run lives only in a hop body.
--
-- Bounds are BUDGETS, not step counts (X51.1): `budgets`/`spent` carry
-- tokens, vendor calls and wall-clock. Hitting a ceiling parks the loop
-- VISIBLY (status='parked', wake_event='desk_raise') — never a silent stop.
--
-- REPAIR (found building this): 0097 rewrote stage_outcomes_kind_ck and
-- silently dropped 'file_ingest', which 0068 had added — every thread
-- file-drop report has been failing its insert since. The constraint below
-- restores it alongside the X43 kinds.

create table if not exists resolution_loops (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null,
  -- the desk thread the narration feed lands in; null for an MCP/worker
  -- dispatched loop (registration), which narrates to its steps only
  thread_id       uuid,
  cargo_order_id  uuid,
  seat            text not null check (seat in ('shipowner', 'charterer')),
  goal            text not null,
  -- X51.3: the candidate-geometry pattern in play, named by the planner and
  -- re-nameable mid-loop (a forward laycan discovered mid-run re-geometries)
  pattern         text,
  status          text not null default 'running'
                    check (status in ('running', 'parked', 'done', 'failed')),
  step_n          int not null default 0,
  -- {tokens, vendor_calls, wall_clock_ms} — the ceilings the planner reasons against
  budgets         jsonb not null default '{}'::jsonb,
  -- {tokens, vendor_calls, started_at} — what has actually been spent
  spent           jsonb not null default '{}'::jsonb,
  -- X51.2 the park: EITHER a timer (wake_at) OR an event (wake_event[+wake_ref])
  wake_at         timestamptz,
  wake_event      text,
  wake_ref        text,
  parked_reason   text,
  deadline_at     timestamptz not null,
  exit            text,
  exit_note       text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

comment on table resolution_loops is 'X51.1/51.2: one row per cargo resolution run through the reasoning seat. The loop plans, acts, sees the outcome with full accumulated context, and decides again — this row is what makes that resumable after any death and replayable for QA. Bounds are BUDGETS (tokens/vendor_calls/wall_clock_ms), never step counts; a hit ceiling parks with wake_event=''desk_raise'' rather than stopping silently. A parked loop carries EITHER wake_at (timer) or wake_event (+optional wake_ref) — the wake dispatcher reads both.';

create index if not exists resolution_loops_tenant_status on resolution_loops (tenant_id, status);
-- the timer scan: the wake cron's only query
create index if not exists resolution_loops_wake_at on resolution_loops (wake_at) where status = 'parked';
-- the event scan: worker completion fires by event name
create index if not exists resolution_loops_wake_event on resolution_loops (wake_event) where status = 'parked';
create index if not exists resolution_loops_order on resolution_loops (cargo_order_id, created_at desc);

alter table resolution_loops enable row level security;
drop policy if exists tenant_isolation on resolution_loops;
create policy tenant_isolation on resolution_loops using (tenant_id = current_tenant_id());
-- the ratchet: the loop is written by the service-role worker only
revoke insert, update, delete on resolution_loops from anon, authenticated;

create table if not exists loop_steps (
  id           uuid primary key default gen_random_uuid(),
  loop_id      uuid not null references resolution_loops(id) on delete cascade,
  tenant_id    uuid not null,
  step_n       int not null,
  kind         text not null check (kind in ('plan', 'act', 'park', 'wake', 'compose', 'clarify', 'error', 'budget')),
  action       text,
  capability   text,
  args         jsonb not null default '{}'::jsonb,
  args_hash    text,
  -- the stage_outcomes row this step's instrument landed as (what a verdict may cite)
  outcome_id   uuid,
  -- X51.4: REQUIRED. One broker-grade line per step, re-runs and errors included.
  narration    text not null,
  payload      jsonb not null default '{}'::jsonb,
  tokens       int not null default 0,
  vendor_calls int not null default 0,
  latency_ms   int,
  error        text,
  created_at   timestamptz not null default now(),
  -- resume idempotency: the loop is strictly sequential, so a double-fired
  -- hop collides here and stops rather than re-running the step (the chain's
  -- (turn_id, capability, args_hash) diff, made a constraint)
  unique (loop_id, step_n)
);

comment on table loop_steps is 'X51.1/51.4: the loop transcript — one row per step, replayable on its own. narration is NOT NULL by design: a step the desk cannot read is a step that did not narrate (X51.4 replaces the mechanical turn_marker as the user-visible surface; markers stay for ops). unique(loop_id, step_n) is the resume constraint — the loop is sequential, so a double-fired hop collides instead of re-running the work.';

create index if not exists loop_steps_loop on loop_steps (loop_id, step_n);
create index if not exists loop_steps_tenant_created on loop_steps (tenant_id, created_at desc);

alter table loop_steps enable row level security;
drop policy if exists tenant_isolation on loop_steps;
create policy tenant_isolation on loop_steps using (tenant_id = current_tenant_id());
revoke insert, update, delete on loop_steps from anon, authenticated;

-- REPAIR: restore 'file_ingest' (0068), dropped by 0097's rewrite.
alter table stage_outcomes drop constraint if exists stage_outcomes_kind_ck;
alter table stage_outcomes add constraint stage_outcomes_kind_ck
  check (kind in (
    'retrieval_plan', 'context_pack', 'engine_run', 'candidate_set',
    'leverage_read', 'strategy', 'draft', 'turn_usage',
    'file_ingest',            -- 0068, dropped by 0097 — restored here
    'sufficiency_verdict', 'behavior_verdict', 'stated_goal'
  ));

notify pgrst, 'reload schema';
