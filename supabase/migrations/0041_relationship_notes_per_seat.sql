-- 0041: relationship notes are PER SEAT, and the write key has to say so.
--
-- `lib/negotiation/relationship.ts` groups its ladders by
-- (tenant, counterparty, acting_for), with a comment explaining exactly why:
--
--   "Grouping on (tenant, counterparty) alone captured acting_for from
--    whichever ladder arrived first and signed every other ladder with it — so a
--    counterparty we have faced from both chairs, who conceded in both,
--    published as 'escalates ~0.6% per round', and the result depended on row
--    arrival order."
--
-- And then it upserted every one of those groups onto
-- `relationship_notes_cp_uidx (tenant_id, counterparty_id)` — one row. The two
-- seat groups overwrote each other, last iteration wins, and the ordering
-- dependence the comment describes was reinstated one line below the fix. The
-- seat was not even stored, so nothing downstream could tell which chair a note
-- described.
--
-- "Conceded" has no meaning without the seat: the same ladder read from the
-- charterer's chair and the owner's chair says opposite things about who gave
-- ground. A note that averages the two is not a weaker signal, it is a wrong one.

alter table relationship_notes
  add column if not exists acting_for text not null default 'seat_unknown';

-- BOTH HALVES, SEPARATELY, because `add column if not exists` is a no-op on the
-- COLUMN and therefore also on its constraint. A partial earlier rollout that
-- created `acting_for` nullable would keep its NULLs: the dedupe below compares
-- `a.acting_for = b.acting_for`, which is NULL for two NULL seats and deletes
-- neither, and the unique index then creates cleanly because Postgres treats
-- NULLs as distinct — so the duplicate this migration exists to remove survives
-- it, silently. Backfill first, then assert.
update relationship_notes set acting_for = 'seat_unknown' where acting_for is null;
alter table relationship_notes alter column acting_for set default 'seat_unknown';
alter table relationship_notes alter column acting_for set not null;

comment on column relationship_notes.acting_for is
  'The chair these statistics were read from. Part of the identity of the row, '
  'not an attribute of it: opening_premium and concession_rate are signed by the '
  'seat, so the same counterparty faced from both chairs is two notes. '
  '''seat_unknown'' when the negotiations carried no acting_for — the deriver '
  'withholds the signed statistics in that case and says so.';

-- NOT NULL with a default rather than a nullable column, because a unique index
-- does not constrain NULLs: two `(t, c, null)` rows are distinct to Postgres, so
-- a nullable seat would silently reopen the duplicate this migration closes.

/*
 * DEDUPLICATE BEFORE THE NEW UNIQUE INDEX.
 *
 * Every existing row backfills to 'seat_unknown', so the new key cannot collide
 * on its own — but `add constraint`/`create unique index` validates existing
 * rows, and a partial rollout that left two rows for one counterparty would take
 * the whole migration down. Keep the most recently recomputed of any duplicate
 * set; the deriver rewrites all of them on its next run anyway.
 */
delete from relationship_notes a
 using relationship_notes b
 where a.tenant_id = b.tenant_id
   and a.counterparty_id is not distinct from b.counterparty_id
   and a.acting_for = b.acting_for
   and (
     coalesce(a.recomputed_at, '-infinity'::timestamptz) < coalesce(b.recomputed_at, '-infinity'::timestamptz)
     or (
       coalesce(a.recomputed_at, '-infinity'::timestamptz) = coalesce(b.recomputed_at, '-infinity'::timestamptz)
       and a.id < b.id
     )
   );

drop index if exists relationship_notes_cp_uidx;

-- PLAIN COLUMNS, deliberately — PostgREST's `on_conflict=` names columns, so an
-- expression index (a `coalesce` over the nullable `counterparty_id`, say)
-- cannot be the arbiter and every upsert would fail with "no unique or
-- exclusion constraint matching". The nullable column is not a live hole here:
-- the only writer filters `.not("counterparty_id", "is", null)` before it
-- groups, so a note without a counterparty is not something this table receives.
create unique index if not exists relationship_notes_cp_seat_uidx
  on relationship_notes (tenant_id, counterparty_id, acting_for);
