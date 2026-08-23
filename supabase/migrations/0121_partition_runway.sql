-- 0121 — X52.5: the partition runway ends 2027-08, and its extension was
-- unowned (2026-08-23 ground-truth audit).
--
-- All five partitioned tables (messages, evidence, audit_log, chat_messages,
-- vessel_positions) run monthly partitions through 2027_08 plus a default.
-- Past that, rows land SILENTLY in the default partition, and re-attaching a
-- real partition over their range means moving those rows out first — an
-- unplanned maintenance window on the hottest tables. This migration extends
-- the monthly series 12 months past the current end (2027-09-01 →
-- 2028-08-01), mirroring 0001's/0010's declaration pattern exactly
-- (`create table if not exists ... partition of ... for values from ... to
-- ...` inside a DO block — idempotent by construction, safe in the apply
-- file's single transaction).
--
-- Each new partition also gets 0010's RLS treatment in the same loop: RLS
-- does NOT recurse from the partitioned parent, and PostgREST exposes
-- partitions as ordinary tables, so a partition created without this is
-- readable cross-tenant the moment it exists (the hole 0010 closed).
-- chat_messages partitions get FORCE RLS as in 0010's creation loop; the
-- other four follow 0010's hole-closing block (enable + revoke).
--
-- The ownership half: partition_runway() below is the read handle for the
-- `partition_runway` ops detector (lib/ops/detect.ts, wired in
-- /api/ops/anomalies) — the verify-applied.sql 90-day runway check, on a
-- clock. It reads the catalogs SECURITY INVOKER (pg_class is
-- world-readable; no table data is exposed) and is service_role-only:
-- PostgREST default grants hand EXECUTE to PUBLIC, so anon/authenticated
-- and PUBLIC are revoked explicitly (0120's pattern) or the advisor fires
-- on a new anon-executable function.

do $$
declare
  cfg record;
  m date;
  part_name text;
begin
  for cfg in select * from (values
    ('messages'),
    ('evidence'),
    ('audit_log'),
    ('chat_messages'),
    ('vessel_positions')
  ) as v(tbl)
  loop
    for m in select generate_series(date '2027-09-01', date '2028-08-01', interval '1 month')::date
    loop
      part_name := format('%s_%s', cfg.tbl, to_char(m, 'YYYY_MM'));
      execute format(
        'create table if not exists %I partition of %I for values from (%L) to (%L);',
        part_name, cfg.tbl, m::text, (m + interval '1 month')::date::text);
      execute format('alter table %I enable row level security;', part_name);
      execute format('revoke all on %I from anon, authenticated;', part_name);
      if cfg.tbl = 'chat_messages' then
        execute format('alter table %I force row level security;', part_name);
      end if;
    end loop;
  end loop;
end $$;

-- The runway read: one row per partitioned parent, the first day of its last
-- monthly partition (mirrors verify-applied.sql's fourth check, all five
-- tables). The detector fires when that date is under 120 days out.
create or replace function partition_runway()
returns table(parent_table text, last_partition_month date)
language sql
stable
security invoker
set search_path = ''
as $$
  select parent.relname::text,
         to_date(max(substring(child.relname from '\d{4}_\d{2}$')), 'YYYY_MM')
  from pg_catalog.pg_class parent
  join pg_catalog.pg_namespace n on n.oid = parent.relnamespace
  join pg_catalog.pg_inherits i on i.inhparent = parent.oid
  join pg_catalog.pg_class child on child.oid = i.inhrelid
  where n.nspname = 'public'
    and parent.relname in ('messages', 'evidence', 'audit_log', 'chat_messages', 'vessel_positions')
    and child.relname ~ '\d{4}_\d{2}$'
  group by parent.relname;
$$;

comment on function partition_runway() is 'X52.5: the partition runway probe for the partition_runway ops detector — per partitioned parent, the first day of its last monthly partition. verify-applied.sql''s 90-day warning, readable on a clock.';

revoke execute on function partition_runway() from anon, authenticated, public;
grant execute on function partition_runway() to service_role;

notify pgrst, 'reload schema';
