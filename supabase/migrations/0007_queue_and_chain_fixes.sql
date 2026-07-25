-- 0007: second hardening pass — the fixes that need schema, not just code.
--
-- Every item here backs a code change in the same commit; the pairing is noted
-- so a reviewer can check both halves together.
--
--   #4  anonymizer starvation, round two   → evidence.anonymize_skip_reason
--   ingest concurrent-delivery race        → ingested_events.claimed_at
--   unassigned_events retry duplicates     → partial unique index
--   audit chain fork                       → chain moves into a trigger

-- ---------------------------------------------------------------------------
-- #4. Anonymizer starvation, round two.
--
-- `skipped_no_class` candidates were left with anonymized_at NULL, so the
-- oldest-first 500-row batch silently filled with permanently-skipped rows and
-- fresh evidence never got anonymized. They now get a terminal anonymized_at
-- (so they leave the candidate window) plus the reason (so they can be
-- re-opened when the vessel finally gains a class — see anonymize.ts phase 0).
-- ---------------------------------------------------------------------------
alter table evidence add column if not exists anonymize_skip_reason text;

comment on column evidence.anonymize_skip_reason is
  'Why the anonymizer set anonymized_at without publishing. Non-null means the '
  'row is parked, not done: the re-open pass clears both columns when the '
  'blocking condition lifts.';

-- The re-open pass looks up parked rows by imo; without this it is a partition
-- scan of the whole evidence table on every anonymizer run.
create index if not exists evidence_parked_idx
  on evidence (imo)
  where anonymize_skip_reason is not null;

-- ---------------------------------------------------------------------------
-- Ingest concurrent-delivery race.
--
-- Two simultaneous deliveries of the same provider event both lost the insert
-- race, both read the dedup row while message_id was still NULL, both concluded
-- "crashed first attempt — recover", and both inserted a `messages` row.
--
-- claimed_at makes the recovery path a CLAIM rather than a read: the winner is
-- whoever's UPDATE ... WHERE message_id IS NULL commits first. Defaulting to
-- now() means the inserting request holds the claim it just created.
-- ---------------------------------------------------------------------------
alter table ingested_events add column if not exists claimed_at timestamptz default now();

comment on column ingested_events.claimed_at is
  'When some request took responsibility for turning this event into a messages '
  'row. A claim older than the staleness window with message_id still NULL is a '
  'crashed attempt and may be re-claimed.';

-- ---------------------------------------------------------------------------
-- unassigned_events duplicates on every retry.
--
-- An event from an unmapped account is stored and 202'd; the provider retries;
-- a second row appears. The table is the operator's queue, so duplicates are
-- not merely untidy — they inflate the backlog and get reprocessed twice.
--
-- Partial, because provider_event_id is nullable and NULLs would otherwise all
-- be distinct anyway; writers do a plain insert and ignore 23505 rather than
-- ON CONFLICT, since a partial index cannot be inferred without its predicate
-- (the 42P10 lesson from vessel_aliases_pending_uidx).
-- ---------------------------------------------------------------------------
create unique index if not exists unassigned_events_provider_event_uidx
  on unassigned_events (provider, provider_event_id)
  where provider_event_id is not null;

-- ---------------------------------------------------------------------------
-- Audit chain fork.
--
-- appendAuditLog read the head hash and appended in two round trips, so two
-- concurrent workers read the same head and both chained off it. The chain
-- forked, which defeats the only property the chain exists to provide.
--
-- The chain now belongs to the database: an advisory lock serialises appenders,
-- and prev_hash/hash are computed in the same statement that inserts the row.
-- Callers supply actor + tool_call only; anything they send for prev_hash/hash
-- is ignored.
-- ---------------------------------------------------------------------------
create extension if not exists pgcrypto with schema extensions;

/**
 * Chain sequence, assigned INSIDE the trigger under the advisory lock.
 *
 * The chain's link order is lock-acquisition order, but created_at and id are
 * both fixed before the lock is taken — created_at defaults to
 * transaction_timestamp() (the transaction's START), and the identity nextval
 * fires when the tuple is formed. So a worker that began its transaction early
 * but reached its audit insert late gets an EARLIER created_at than the row it
 * actually chains off. Verifying in created_at order then reports a fork in a
 * perfectly intact chain — and a tamper-evidence alarm that cries wolf under
 * normal concurrency gets muted, which is worse than not having one.
 */
create sequence if not exists audit_log_seq;
alter table audit_log add column if not exists chain_seq bigint;
create index if not exists audit_log_head_idx on audit_log (chain_seq desc);

create or replace function audit_log_chain()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  prev bytea;
begin
  -- Serialise appenders. Transaction-scoped, so it releases on commit/rollback
  -- and a crashed appender cannot wedge the chain.
  perform pg_advisory_xact_lock(hashtext('audit_log_chain'));

  select a.hash into prev
  from audit_log a
  order by a.chain_seq desc
  limit 1;

  new.chain_seq := nextval('audit_log_seq');
  new.prev_hash := prev;
  new.hash := extensions.digest(
    coalesce(prev, ''::bytea) ||
    convert_to(
      coalesce(new.actor, '') || '|' ||
      coalesce(new.tool_call::text, '') || '|' ||
      to_char(new.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.USOF'),
      'UTF8'
    ),
    'sha256'
  );
  return new;
end;
$$;

comment on function audit_log_chain() is
  'Computes prev_hash/hash under an advisory lock so concurrent appenders '
  'cannot fork the chain. Client-supplied prev_hash/hash are overwritten.';

drop trigger if exists audit_log_chain_trg on audit_log;
create trigger audit_log_chain_trg
  before insert on audit_log
  for each row execute function audit_log_chain();

-- Verifier: recompute the chain and return the first row that does not match.
-- Empty result = intact. Exposed as a function so the eval harness and an
-- operator can both ask the same question.
create or replace function audit_log_verify(p_from timestamptz default null)
returns table (id bigint, created_at timestamptz, problem text)
language plpgsql
stable
set search_path = public, extensions
as $$
declare
  r record;
  expected_prev bytea := null;
  first_row boolean := true;
begin
  for r in
    select a.id, a.created_at, a.actor, a.tool_call, a.prev_hash, a.hash
    from audit_log a
    where p_from is null or a.created_at >= p_from
    order by a.chain_seq
  loop
    if not first_row and r.prev_hash is distinct from expected_prev then
      id := r.id; created_at := r.created_at;
      problem := 'prev_hash does not match the preceding row''s hash (chain fork or deletion)';
      return next;
      return;
    end if;

    if r.hash is distinct from extensions.digest(
      coalesce(r.prev_hash, ''::bytea) ||
      convert_to(
        coalesce(r.actor, '') || '|' ||
        coalesce(r.tool_call::text, '') || '|' ||
        to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.USOF'),
        'UTF8'
      ),
      'sha256'
    ) then
      id := r.id; created_at := r.created_at;
      problem := 'hash does not match the row contents (row was modified after insert)';
      return next;
      return;
    end if;

    expected_prev := r.hash;
    first_row := false;
  end loop;
end;
$$;
