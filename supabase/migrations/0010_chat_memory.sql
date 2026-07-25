-- 0010: F14 conversation memory + F9 client-profile derivation support.
--
-- Numbered 0010 deliberately: 0008/0009 are left free for the routing/voyage
-- track so two concurrent workstreams cannot claim the same migration number.
--
-- Core principle (SOW F14): ARTIFACTS ARE THE MEMORY. Conversation state is
-- references to typed rows, not prose. An idle thread rehydrates in a few
-- hundred tokens because its meaning lives here, not in a transcript.

-- ---------------------------------------------------------------------------
-- chat_threads — one thread per vessel / negotiation / job (F12 IA)
-- ---------------------------------------------------------------------------
create table if not exists chat_threads (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  desk_id      uuid references desks(id),
  title        text,
  kind         text not null default 'adhoc',   -- brief|negotiation|matching|estimate|adhoc
  linked_refs  jsonb not null default '{}'::jsonb,  -- {vessel_imo, cargo_order_id, negotiation_id, …}
  created_at   timestamptz not null default now(),
  archived_at  timestamptz,
  constraint chat_threads_kind_ck
    check (kind in ('brief', 'negotiation', 'matching', 'estimate', 'adhoc'))
);
create index if not exists chat_threads_tenant_idx
  on chat_threads (tenant_id, coalesce(archived_at, 'infinity'::timestamptz), created_at desc);

alter table chat_threads enable row level security;
drop policy if exists tenant_isolation on chat_threads;
create policy tenant_isolation on chat_threads using (tenant_id = current_tenant_id());

-- ---------------------------------------------------------------------------
-- chat_messages — append-only transcript, monthly partitions
--
-- tenant_id is denormalised onto the row. The SOW sketch keys it by thread_id
-- alone, but "RLS on tenant_id everywhere" is a non-negotiable (§4), and a
-- policy that subqueries chat_threads on every row read is both slower and a
-- second place for the isolation rule to be wrong.
-- ---------------------------------------------------------------------------
create table if not exists chat_messages (
  id          uuid not null default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  thread_id   uuid not null,                    -- no FK: parent is fine, but keep
                                                 -- partition maintenance unconstrained
  role        text not null,                    -- user|assistant
  content     text not null,
  /** Stage outcomes produced by this turn, by id — the artifacts-are-memory link. */
  outcome_ids uuid[] not null default '{}',
  created_at  timestamptz not null default now(),
  primary key (id, created_at),
  constraint chat_messages_role_ck check (role in ('user', 'assistant'))
) partition by range (created_at);

create index if not exists chat_messages_thread_idx
  on chat_messages (thread_id, created_at);

alter table chat_messages enable row level security;
drop policy if exists tenant_isolation on chat_messages;
create policy tenant_isolation on chat_messages using (tenant_id = current_tenant_id());

-- ---------------------------------------------------------------------------
-- thread_state — typed compaction. FIELDS, NOT A PROSE BLOB.
--
-- constraints/decisions/commitments are APPEND-ONLY within the thread: later
-- compaction rounds may add, never drop. That is enforced by trigger below,
-- not by convention — "we compress volume, never obligations" is the whole
-- guarantee, and a guarantee that lives only in application code is a wish.
-- ---------------------------------------------------------------------------
create table if not exists thread_state (
  thread_id                    uuid primary key references chat_threads(id) on delete cascade,
  tenant_id                    uuid not null references tenants(id),
  intent                       text,
  acting_for                   text,            -- charterer|owner|operator|broker_for_x
  /**
   * How acting_for was decided: {source, confidence, model_id, evidence,
   * decided_at, confirmed_by_user}. A wrong seat inverts verdict, breakeven and
   * negotiation direction, so an inferred one must never be presented as
   * confirmed.
   */
  acting_for_provenance        jsonb,
  entities                     jsonb not null default '[]'::jsonb,
  constraints                  jsonb not null default '[]'::jsonb,   -- append-only
  decisions                    jsonb not null default '[]'::jsonb,   -- append-only
  commitments                  jsonb not null default '[]'::jsonb,   -- append-only
  open_questions               jsonb not null default '[]'::jsonb,   -- may close, so not append-only
  compacted_through_message_id uuid,
  /**
   * Turns the conservation check refused to fold, carried by reference.
   * Without this the cursor had to stop at the first unfoldable turn, and since
   * the backlog read starts AT the cursor, one early turn froze compaction for
   * the whole thread — everything after it was absent from state, absent from
   * the window, and unmarked.
   */
  pinned_message_ids           uuid[] not null default '{}',
  updated_at                   timestamptz not null default now()
);

alter table thread_state enable row level security;
drop policy if exists tenant_isolation on thread_state;
create policy tenant_isolation on thread_state using (tenant_id = current_tenant_id());

/**
 * Every element id present in OLD must still be present in NEW.
 *
 * Compaction is extraction into a closed schema, not summarization — an
 * obligation the desk stated in turn 3 must survive every later round. The
 * failure this prevents is silent and expensive: a constraint ("max age 15")
 * quietly dropped during compaction is indistinguishable, downstream, from one
 * the desk never stated.
 */
create or replace function thread_state_append_only()
returns trigger
language plpgsql
as $$
declare
  fld text;
  missing text;
begin
  -- NOTE ON RETRACTION: the check below is by ID PRESENCE, so marking an item
  -- retracted (a field change) passes, while removing it does not. That is
  -- deliberate — "this is wrong" must be representable without ever deleting
  -- the record of what was believed and when.
  foreach fld in array array['constraints', 'decisions', 'commitments'] loop
    select string_agg(old_id, ', ') into missing
    from (
      select jsonb_array_elements(to_jsonb(old) -> fld) ->> 'id' as old_id
      -- EXCEPT ALL, not EXCEPT: plain EXCEPT dedupes, so an id present twice in
      -- OLD and once in NEW would look preserved when one copy was dropped.
      except all
      select jsonb_array_elements(to_jsonb(new) -> fld) ->> 'id'
    ) dropped
    where old_id is not null;

    if missing is not null then
      raise exception
        'thread_state.% is append-only within a thread; refusing to drop id(s): %',
        fld, missing
        using errcode = 'check_violation';
    end if;
  end loop;
  -- Pin identity. An upsert keyed on thread_id alone carries no tenant
  -- predicate, so a caller could otherwise overwrite another tenant's row AND
  -- re-home it by supplying a different tenant_id — after which the true owner's
  -- tenant-filtered reads return an empty state and the thread is amnesiac.
  if new.tenant_id is distinct from old.tenant_id then
    raise exception 'thread_state.tenant_id is immutable (% -> %)', old.tenant_id, new.tenant_id
      using errcode = 'check_violation';
  end if;
  if new.thread_id is distinct from old.thread_id then
    raise exception 'thread_state.thread_id is immutable' using errcode = 'check_violation';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists thread_state_append_only_trg on thread_state;
create trigger thread_state_append_only_trg
  before update on thread_state
  for each row execute function thread_state_append_only();

-- ---------------------------------------------------------------------------
-- stage_outcomes — the persisted, citable artifacts a thread is made of
-- ---------------------------------------------------------------------------
create table if not exists stage_outcomes (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  thread_id  uuid references chat_threads(id) on delete cascade,
  kind       text not null,   -- retrieval_plan|context_pack|engine_run|candidate_set|
                              -- leverage_read|strategy|draft
  payload    jsonb not null,
  created_at timestamptz not null default now(),
  constraint stage_outcomes_kind_ck check (kind in (
    'retrieval_plan', 'context_pack', 'engine_run', 'candidate_set',
    'leverage_read', 'strategy', 'draft'
  ))
);
create index if not exists stage_outcomes_thread_idx on stage_outcomes (thread_id, created_at desc);

alter table stage_outcomes enable row level security;
drop policy if exists tenant_isolation on stage_outcomes;
create policy tenant_isolation on stage_outcomes using (tenant_id = current_tenant_id());

-- ---------------------------------------------------------------------------
-- Assembly telemetry — the evals F14 mandates need somewhere to land.
--
-- elision rate per thread and repeat-question rate are dashboard alarms, so
-- every assembled turn records what it dropped and at which degrade form.
-- ---------------------------------------------------------------------------
create table if not exists context_assemblies (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id),
  thread_id      uuid not null references chat_threads(id) on delete cascade,
  message_id     uuid,
  assembler_version text not null,
  budget_tokens  integer not null,
  used_tokens    integer not null,
  layers         jsonb not null,   -- per-layer: cap, used, admitted, degraded, elided
  elisions       jsonb not null default '[]'::jsonb,
  created_at     timestamptz not null default now()
);
create index if not exists context_assemblies_thread_idx
  on context_assemblies (thread_id, created_at desc);

alter table context_assemblies enable row level security;
drop policy if exists tenant_isolation on context_assemblies;
create policy tenant_isolation on context_assemblies using (tenant_id = current_tenant_id());

-- ---------------------------------------------------------------------------
-- chat_messages partitions — same cadence as messages/evidence in 0001
-- ---------------------------------------------------------------------------
do $$
declare
  m date;
  part_name text;
begin
  for m in select generate_series(date '2026-07-01', date '2027-08-01', interval '1 month')::date
  loop
    part_name := format('chat_messages_%s', to_char(m, 'YYYY_MM'));
    execute format(
      'create table if not exists %I partition of chat_messages for values from (%L) to (%L);',
      part_name, m::text, (m + interval '1 month')::date::text);
    -- RLS does NOT recurse from the partitioned parent. A query naming a
    -- partition directly is checked against THAT relation's policies, and
    -- PostgREST exposes partitions as ordinary tables — so without this,
    -- GET /rest/v1/chat_messages_2026_07 returns every tenant's transcript.
    execute format('alter table %I enable row level security;', part_name);
    execute format('alter table %I force row level security;', part_name);
    execute format('revoke all on %I from anon, authenticated;', part_name);
  end loop;
  execute 'create table if not exists chat_messages_default partition of chat_messages default;';
  execute 'alter table chat_messages_default enable row level security;';
  execute 'alter table chat_messages_default force row level security;';
  execute 'revoke all on chat_messages_default from anon, authenticated;';
end $$;

-- ---------------------------------------------------------------------------
-- Pre-existing partitions from 0001 have the same hole: evidence_*, messages_*,
-- audit_log_* and vessel_positions_* were created under partitioned parents
-- whose RLS never reached them. Close it for every partition of every
-- tenant-scoped partitioned table.
-- ---------------------------------------------------------------------------
do $$
declare r record;
begin
  for r in
    select c.relname
    from pg_class c
    join pg_inherits i on i.inhrelid = c.oid
    join pg_class p on p.oid = i.inhparent
    where p.relname in ('messages', 'evidence', 'audit_log', 'vessel_positions')
      and c.relkind = 'r'
  loop
    execute format('alter table %I enable row level security;', r.relname);
    execute format('revoke all on %I from anon, authenticated;', r.relname);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- audit_log was in NEITHER RLS array in 0001, so it has never had RLS at all —
-- and 0007 made it more sensitive by moving chain computation into it. Worker
-- tool_call payloads carry tenant identifiers, so an authenticated user could
-- read the whole cross-tenant activity ledger. Service-role only.
-- ---------------------------------------------------------------------------
alter table audit_log enable row level security;
revoke all on audit_log from anon, authenticated;

-- ---------------------------------------------------------------------------
-- F9: client_profiles gains provenance + the seat model the estimator needs.
--
-- side_profile is in the SOW §4.2 sketch but absent from 0001.
-- derivation records HOW a profile was derived, because the deal tables carry
-- no desk_id yet — see lib/pipeline/client-profile.ts for what that costs.
-- ---------------------------------------------------------------------------
alter table client_profiles add column if not exists side_profile jsonb;
alter table client_profiles add column if not exists derivation jsonb;

comment on column client_profiles.derivation is
  'How this row was derived: {grain, window_days, counts, sources, deriver_version}. '
  'grain = "desk" once the deal tables carry desk_id; "tenant" while they do not, '
  'meaning every desk in the tenant shares one derived picture.';
