-- 0037: the P&C hatch at the THREAD, and the voyage thread kind.
--
-- Market-Execution-SOW X8.2 and X5.1, on the chat side. 0033 (`kimi`) added
-- `private` to the deal rows the release worker reads — fixtures, cargo_orders,
-- negotiations, evidence — and that is the enforcement point. But X8.2 says the
-- desk marks "a specific thread/deal private", and the THREAD is the surface a
-- desk actually has in front of it: nobody flags an `evidence` row by hand.
--
-- So the thread carries the intent and CASCADES it to the deal rows, which is
-- the only way marking a thread private can mean anything. Without the cascade
-- the flag would be a checkbox that changes nothing — worse than absent, because
-- the desk would believe it had exercised a contractual obligation it had not.

alter table chat_threads add column if not exists private boolean not null default false;
alter table chat_threads add column if not exists private_set_at timestamptz;
alter table chat_threads add column if not exists private_reason text;

comment on column chat_threads.private is
  'X8.2 P&C hatch. Set BEFORE the data reaches embargo; the release worker '
  'honours the flag on the linked deal rows (0033). One-way in v1: a thread can '
  'be made private, never un-private, because un-privating cannot recall what '
  'has already released.';

/**
 * The voyage thread kind (X5.1: one thread per voyage, chat-first IA).
 *
 * `voyages.thread_ref` (0035) is free text, so nothing binds a voyage to a real
 * thread. Adding the kind is the half this session owns; the binding is noted
 * for `kimi` rather than done here, because `voyages` is theirs.
 */
alter table chat_threads drop constraint if exists chat_threads_kind_ck;
alter table chat_threads add constraint chat_threads_kind_ck
  check (kind in ('brief', 'negotiation', 'matching', 'estimate', 'voyage', 'adhoc'));

-- Partial index over the flagged threads. NOT for the release worker — that
-- worker reads the deal rows, never `chat_threads`, and saying otherwise
-- described a query nobody makes. This flag's effect is the cascade at PATCH
-- time plus the record of what the desk claimed; the index serves listing those
-- claims, which is what a dispute asks for.
create index if not exists chat_threads_private_idx
  on chat_threads (tenant_id, id) where private;

/*
 * NO CASCADE TRIGGER HERE — deliberately, after finding one already built.
 *
 * `kimi` shipped `/api/market/private` for X8.2 with the parts that matter and
 * that a trigger cannot have: an audit entry (`market:private_flag`) naming the
 * actor, and a check against `market_contributions` for whether the row has
 * already left. "When did this desk claim P&C on this fixture" is exactly the
 * question a charterparty dispute asks, and a database trigger firing silently
 * answers it with nothing.
 *
 * A trigger would also have been a SECOND writer of those columns, disagreeing
 * with the first about reversibility. So the thread carries the desk-facing
 * flag and the route delegates each linked row to the audited path — one code
 * path writes those columns, and it is the one that leaves a record.
 *
 * The route marks `negotiations`, `fixtures` and `evidence`: exactly the three
 * the release worker filters on. `cargo_orders.private` exists but is read
 * nowhere, so setting it would withhold nothing while reporting that it had.
 *
 * The reach of that cascade is exactly `linked_refs`, whose keys 0010 documents
 * with a "…" and nothing validated. `POST /api/chat/threads` now names and
 * checks them, because a key nobody writes is a row nobody protects and a
 * malformed id is a claim that covers nothing.
 */
comment on column chat_threads.linked_refs is
  'What the thread is about: {vessel_imo, negotiation_id, cargo_order_id, '
  'fixture_id, evidence_id, estimate_id}. The uuid keys are validated on POST '
  'and are what the X8.2 P&C cascade reaches — an unlinked row is not covered.';

/**
 * ONE-WAY, ENFORCED, not merely asserted in a comment.
 *
 * `chat_threads` is tenant-writable — 0010's policy is `FOR ALL` and no
 * migration revokes DML — so a tenant JWT could PostgREST-update `private` back
 * to false directly, past the route that refuses it. The column comment claimed
 * "never un-private" while nothing stopped it, which is the shape of promise
 * this codebase keeps finding: a rule stated where it cannot be enforced.
 *
 * Clearing it cannot recall what has already released, so the database refuses
 * the write rather than letting a desk believe it undid something.
 */
create or replace function chat_threads_private_is_one_way()
returns trigger
language plpgsql
as $$
begin
  if old.private and not new.private then
    raise exception
      'chat_threads.private cannot be cleared: releases already made cannot be recalled. '
      'An individual unreleased row can still be un-marked via /api/market/private.'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists chat_threads_private_one_way_trg on chat_threads;
create trigger chat_threads_private_one_way_trg
  before update of private on chat_threads
  for each row execute function chat_threads_private_is_one_way();
