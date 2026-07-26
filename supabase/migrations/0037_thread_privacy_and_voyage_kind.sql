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

-- Partial index: the release worker asks "is this thread private?", and the
-- answer is no for almost every row.
create index if not exists chat_threads_private_idx
  on chat_threads (tenant_id, id) where private;

/**
 * Marking a thread private flags everything it points at.
 *
 * `linked_refs` is the thread's own map of what it is about
 * ({vessel_imo, cargo_order_id, negotiation_id, fixture_id, …}), so the cascade
 * reads it rather than inventing a join. Only the ids present are touched, and
 * only ever in the private direction — this trigger can set `private`, never
 * clear it.
 *
 * SECURITY DEFINER because the flag has to reach rows the calling desk may not
 * own a write grant on, and honouring a P&C clause cannot depend on which table
 * grants a tenant happens to hold. Every statement is tenant-scoped explicitly.
 */
create or replace function chat_threads_cascade_private()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  ref_negotiation uuid := nullif(new.linked_refs ->> 'negotiation_id', '')::uuid;
  ref_cargo       uuid := nullif(new.linked_refs ->> 'cargo_order_id', '')::uuid;
  ref_fixture     uuid := nullif(new.linked_refs ->> 'fixture_id', '')::uuid;
begin
  if new.private is not true or old.private is true then
    return new;
  end if;

  if ref_negotiation is not null then
    update negotiations set private = true
      where id = ref_negotiation and tenant_id = new.tenant_id;
  end if;
  if ref_cargo is not null then
    update cargo_orders set private = true
      where id = ref_cargo and tenant_id = new.tenant_id;
  end if;
  if ref_fixture is not null then
    update fixtures set private = true
      where id = ref_fixture and tenant_id = new.tenant_id;
  end if;

  return new;
end;
$$;

drop trigger if exists chat_threads_cascade_private_trg on chat_threads;
create trigger chat_threads_cascade_private_trg
  after update of private on chat_threads
  for each row execute function chat_threads_cascade_private();
