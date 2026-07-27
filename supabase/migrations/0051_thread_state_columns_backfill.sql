-- 0051: make `thread_state` match 0010, column by column, whatever it looks like now.
--
-- A live chat turn failed with:
--
--   seat state not saved (saveState failed: Could not find the
--   'acting_for_provenance' column of 'thread_state' in the schema cache)
--
-- `thread_state` is created in exactly one place — 0010 — and that column is in
-- its `create table` body. So the table exists (PostgREST found it) while one of
-- its columns does not, and there are only two ways that happens:
--
--   1. `create table IF NOT EXISTS` met a table that already existed, from an
--      earlier partial run or a hand-made one, and silently added NOTHING. The
--      guard that makes a migration re-runnable is the same guard that makes it
--      a no-op against a table that is out of date — it protects the run, not
--      the schema.
--   2. The column exists and PostgREST's schema cache predates it. PGRST204 is
--      exactly that error, and it looks identical from the application side.
--
-- This migration closes both without needing to know which, because every
-- statement is a no-op in the case where it was not the problem. `add column if
-- not exists` fixes (1) and costs nothing under (2); the reload at the bottom
-- fixes (2) and costs nothing under (1).
--
-- WHY EVERY COLUMN AND NOT JUST THE ONE THAT FAILED. If cause (1) is what
-- happened, `acting_for_provenance` is not specially missing — it is simply the
-- first one a code path happened to write. Patching the column named in the
-- error and stopping is how the next turn fails on `pinned_message_ids` and the
-- one after that on `open_questions`. The whole 0010 shape is asserted here so
-- the answer is "yes" once rather than five times.
--
-- The defaults and nullability match 0010 exactly. A column added here must be
-- indistinguishable from one 0010 created, or a database repaired by this file
-- and one built cleanly from 0010 would diverge — and the divergence would only
-- show up the next time someone read the schema and believed it.

alter table thread_state add column if not exists intent                       text;
alter table thread_state add column if not exists acting_for                   text;
alter table thread_state add column if not exists acting_for_provenance        jsonb;
alter table thread_state add column if not exists entities                     jsonb not null default '[]'::jsonb;
alter table thread_state add column if not exists constraints                  jsonb not null default '[]'::jsonb;
alter table thread_state add column if not exists decisions                    jsonb not null default '[]'::jsonb;
alter table thread_state add column if not exists commitments                  jsonb not null default '[]'::jsonb;
alter table thread_state add column if not exists open_questions               jsonb not null default '[]'::jsonb;
alter table thread_state add column if not exists compacted_through_message_id uuid;
alter table thread_state add column if not exists pinned_message_ids           uuid[] not null default '{}';
alter table thread_state add column if not exists updated_at                   timestamptz not null default now();

comment on column thread_state.acting_for_provenance is
  'How acting_for was decided: {source, confidence, model_id, evidence, '
  'decided_at, confirmed_by_user}. A wrong seat inverts verdict, breakeven and '
  'negotiation direction, so an inferred one must never be presented as confirmed.';

/*
 * TELL PostgREST, don't wait for it.
 *
 * PostgREST serves from a cached schema and reloads on its own schedule; until
 * it does, a column that exists in Postgres does not exist as far as the API is
 * concerned, and the application sees PGRST204 — which is indistinguishable
 * from the column genuinely being absent. Any migration that adds a column the
 * REST layer will be asked for should say so, or the fix appears not to have
 * worked and someone re-runs it looking for a second bug.
 */
notify pgrst, 'reload schema';
