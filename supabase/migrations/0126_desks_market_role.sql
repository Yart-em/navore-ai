-- 0126 — X52.9 item 6: desks.market_role + desks.default_seat — the desk's
-- DECLARED side, so per-thread seat inference has something explicit to
-- defer to.
--
-- THE DEFECT: the copilot's seat (shipowner | charterer — which way a rate
-- cuts, what the ranking leads with) was inferred PER THREAD from the ask
-- (X43.3a's resolveSeat). A desk that IS an owner desk had to let every
-- bare ask default to the cargo seat and then correct it.
--
-- THE SHAPE: two nullable columns, both 'shipowner' | 'charterer' when set.
-- market_role says what the desk IS; default_seat is the optional explicit
-- default side (wins over market_role when both are set). NULL keeps
-- today's per-thread inference EXACTLY — the read-path rule (X52.9.6,
-- lib/copilot/reasoning-loop.ts): an explicit desk default wins over any
-- inferred seat; null changes nothing.
--
-- No backfill: no desk's role is guessed for it. The desk sets it (or the
-- onboarding flow does, when one exists).

alter table desks add column if not exists market_role text check (market_role in ('shipowner', 'charterer'));
alter table desks add column if not exists default_seat text check (default_seat in ('shipowner', 'charterer'));

comment on column desks.market_role is 'X52.9.6: what the desk IS — shipowner | charterer. NULL = undeclared; per-thread seat inference runs as before.';
comment on column desks.default_seat is 'X52.9.6: the desk''s explicit default copilot seat — wins over market_role and over ANY per-thread inference when set. NULL = infer per thread (today''s behavior).';

notify pgrst, 'reload schema';
