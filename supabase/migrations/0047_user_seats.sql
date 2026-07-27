-- 0047: the seats a user sits in, and whether they have been onboarded
-- (session `ui`, 2026-07-27).
--
-- Artem's constraint: a desk is often several of these at once — "sometimes
-- they could be all three or two capabilities". So this is an ARRAY, not a
-- column with one value, and the onboarding picker is multi-select.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHY "SEATS" AND NOT "ROLE"
-- ─────────────────────────────────────────────────────────────────────────
-- `users.role` already exists and means something else entirely — owner |
-- member | analyst, the PERMISSION model, read by `canManageRoster` and
-- enforced by 0026's RLS. A seat is which side of the table this person trades
-- from, which is the vocabulary `lib/negotiation/seat.ts` and `acting_for`
-- already use. Two meanings for one word is how the desk-visibility confusion
-- started, so they get different words.
--
-- ─────────────────────────────────────────────────────────────────────────
-- WHAT A SEAT DOES, AND WHAT IT MUST NEVER DO
-- ─────────────────────────────────────────────────────────────────────────
-- It seeds `acting_for`, which decides whether walk-away is a floor or a
-- ceiling and which way the strategy pushes (`lib/negotiation/options.ts`).
-- That is a DEFAULT for what the product SHOWS.
--
-- It grants nothing. No RLS policy reads this column and none should: a user
-- who edits their own seats must not thereby reach data they could not reach
-- before. Capabilities *shown* change; capabilities *enforced* do not. If a
-- future policy is tempted to read `seats`, note that this column IS
-- self-writable by design (a broker who took the wrong seat must be able to
-- fix it without an admin), which is exactly why it cannot gate anything.

alter table users add column if not exists seats text[] not null default '{}';

-- The vocabulary, constrained. `resolveSide` in lib/negotiation/seat.ts maps
-- these; an unconstrained free-text array would let a typo silently produce a
-- seat with no side, and a seat with no side renders every rate unsigned.
alter table users drop constraint if exists users_seats_vocab;
alter table users add constraint users_seats_vocab
  check (seats <@ array['broker','owner','charterer','operator']::text[]);

-- Distinct from "seats is empty": a desk that deliberately skipped the question
-- is not the same as one that has not been asked, and only the second should be
-- prompted again. X8.1's gate is the model — consent absent is not consent
-- refused.
alter table users add column if not exists onboarded_at timestamptz;

comment on column users.seats is
  'Which side(s) of the table this user trades from: broker|owner|charterer|operator. Multi-valued because a desk is often several. Seeds acting_for; grants nothing, and no RLS policy may read it — the column is self-writable so a wrong seat is fixable without an admin, which is precisely why it cannot gate access.';

comment on column users.onboarded_at is
  'Set when the user answers or explicitly skips the seat question. Distinguishes "skipped" from "never asked" so only the latter is prompted again.';
