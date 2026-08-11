-- 0106 — X1.3: the cross-tenant merge tombstone. The cross-tenant pass
-- (lib/market/cross-tenant.ts, chained from the release worker) folds market
-- rows for the SAME fixture heard by several desks into ONE row — the exact
-- identity key misses a one-day laycan drift or an imo-vs-name+band keying
-- split, so the merge happens here, post-release. The absorbed row is never
-- deleted: merged_into names its canonical row, merged_at stamps when, and
-- every live read filters merged_into is null (the tombstone stays for
-- history and audit).

alter table market_fixtures add column if not exists merged_into uuid;
alter table market_fixtures add column if not exists merged_at timestamptz;

comment on column market_fixtures.merged_into is 'X1.3: set when the cross-tenant pass folded this row into another market_fixtures row (the same fixture heard by another desk under a drifted key). Tombstoned rows stay for history; every live read filters merged_into is null.';
comment on column market_fixtures.merged_at is 'X1.3: when the cross-tenant fold happened.';

create index if not exists market_fixtures_merged_into_idx on market_fixtures (merged_into) where merged_into is not null;
