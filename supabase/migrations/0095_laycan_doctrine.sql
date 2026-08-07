-- 0095 — X42.33(o): SPOT/PROMPT → laycan mapping is DOCTRINE-STORE DATA,
-- desk-tunable, never hardcoded — and every inferred laycan is LABELLED
-- (a stated laycan and an inferred one must never look alike).
--
-- MODE is explicit because the two rule families read their numbers
-- differently, and a desk editing this table must never have to guess which:
--   offset_days   → window = today + days_from … today + days_to  (SPOT, PROMPT)
--   day_of_month  → window = the Nth … Mth of the named month     (early/mid/end)
-- A day_of_month rule is CLAMPED to the month's real last day at use, so
-- 'end_month' (21–31) yields 21–30 in September and 21–28/29 in February
-- rather than spilling into the next month.

create table if not exists laycan_doctrine (
  term        text primary key,          -- lowercase matcher: 'spot', 'prompt', 'early_month', …
  mode        text not null default 'offset_days'
                check (mode in ('offset_days', 'day_of_month')),
  days_from   int not null,              -- offset_days: today + N | day_of_month: day N
  days_to     int not null,              -- offset_days: today + M | day_of_month: day M (clamped)
  note        text,
  provenance  text not null default 'X42.33(o) seed',
  updated_at  timestamptz not null default now(),
  check (days_to >= days_from),
  -- a day_of_month rule must name real calendar days; the clamp handles the
  -- short-month tail, but 0 or 32 is an editing mistake, not a policy
  check (mode <> 'day_of_month' or (days_from between 1 and 31 and days_to between 1 and 31)),
  check (mode <> 'offset_days' or days_from >= 0)
);

-- forward-compatible with any hand-applied 0095 that predates the mode column
alter table laycan_doctrine add column if not exists mode text not null default 'offset_days';

comment on table laycan_doctrine is 'X42.33(o): the SPOT/PROMPT→laycan mapping, desk-editable doctrine. Every laycan inferred from it carries its rule on the order (terms.laycan_inferred) and in the band notes — inferred never looks stated. mode says how days_from/days_to are read: offset_days (today+N) or day_of_month (the Nth, clamped to month end).';

alter table laycan_doctrine enable row level security;
drop policy if exists read_all on laycan_doctrine;
create policy read_all on laycan_doctrine for select using (auth.role() = 'authenticated');

insert into laycan_doctrine (term, mode, days_from, days_to, note) values
  ('spot',        'offset_days',   0, 10, 'SPOT — the run''s silent today+10, now named and tunable'),
  ('prompt',      'offset_days',   0, 7,  'PROMPT — tighter than SPOT by broker convention'),
  ('early_month', 'day_of_month',  1, 10, '"early <month>" → the month''s 1st–10th'),
  ('mid_month',   'day_of_month', 11, 20, '"mid <month>" → 11th–20th'),
  ('end_month',   'day_of_month', 21, 31, '"end <month>" → 21st–month end (clamped per month at use)')
on conflict (term) do nothing;
