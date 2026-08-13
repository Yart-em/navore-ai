-- 0112: X46.4 — live bunker prices (bulugo.com), append-only with a latest view.
--
-- The source: https://bulugo.com/bunker-prices loads its figures from the
-- page's own JSON endpoint, https://bulugo.com/prices.json (verified
-- 2026-08-12: { lastUpdated, ports: [{ name, country, region, fuels:
-- { VLSFO|MGO|IFO380|LSMGO: { price, currency:"USD", unit:"MT", price_min,
-- price_max, price_change } } }] } — 94 ports, 4 regions, refreshed ~2h;
-- robots.txt allows the fetch). This resolves the standing "hub feed is a
-- procurement item" placeholder behind BUNKER_PRICE_USD / the $620 fallback.
--
-- Rows are APPEND-ONLY: a price on an old estimate stays auditable. The
-- as_of is the FEED's lastUpdated, never our fetch time — staleness is
-- judged against when the number was true, not when we copied it.

create table if not exists bunker_prices (
  id          bigint generated always as identity primary key,
  port        text not null,              -- the bulugo port name, verbatim
  port_code   text,                       -- UN/LOCODE when our gazetteer resolves it; null = unresolved (named in the worker's stats, never guessed)
  region      text,
  grade       text not null check (grade in ('vlsfo','mgo','ifo380','lsmgo')),
  usd_mt      numeric not null check (usd_mt > 0),
  as_of       timestamptz not null,       -- the feed's lastUpdated
  source      text not null default 'bulugo',
  fetched_at  timestamptz not null default now(),
  unique (port, grade, as_of)             -- a re-fetch of the same window dedupes; history never overwrites
);

comment on table bunker_prices is 'X46.4: bulugo.com hub prices, append-only. The read path (lib/engine/bunker.ts bunkerQuote) serves the TCT estimator AND the matching env from this table — one read, one basis string, or the lanes diverge on the fuel number.';

create index if not exists bunker_prices_latest_idx on bunker_prices (port, grade, as_of desc);

-- the read path's entry point: the newest row per (port, grade)
create or replace view bunker_prices_latest as
  select distinct on (port, grade)
    port, port_code, region, grade, usd_mt, as_of, source, fetched_at
  from bunker_prices
  order by port, grade, as_of desc;

alter view bunker_prices_latest set (security_invoker = true);

comment on view bunker_prices_latest is 'X46.4: newest price per (port, grade) over the append-only table. The 12h staleness rule lives in the reader, not the view — a stale row is served AS stale, with its age named.';

-- shared read-only reference plane (the regulatory_bans pattern): every
-- tenant reads prices; only the service role (the refresh worker) writes
alter table bunker_prices enable row level security;
drop policy if exists read_all on bunker_prices;
create policy read_all on bunker_prices for select using (auth.role() = 'authenticated');
revoke insert, update, delete on bunker_prices from anon, authenticated;

notify pgrst, 'reload schema';
