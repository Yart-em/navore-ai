-- 0075: cargo_orders.private + heard_at (X31's mapping assumed them; the
-- table never had them — a received order is a fact dated to when it was
-- HEARD, and a desk's own orders are private until they aren't).

alter table cargo_orders add column if not exists private boolean not null default false;
comment on column cargo_orders.private is 'X31/X36.3: a desk''s own order is private-plane. TRUE never crosses to the shared market plane in any form (the anonymizer reads it, or the row is withheld).';

alter table cargo_orders add column if not exists heard_at timestamptz;
comment on column cargo_orders.heard_at is 'X31.1: when the order was HEARD (the message date), never when it was inserted. NULL on rows that predate the column.';

notify pgrst, 'reload schema';
