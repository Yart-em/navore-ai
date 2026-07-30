-- 0071: bounty #14 completion — vessel_key must trim like the JS mirror does.
--
-- Postgres cannot ALTER a generated column's expression, so: drop the
-- constraint it feeds, drop the column, re-add with btrim, re-add the
-- constraint. Idempotent and safe whether 0070 was applied or not (the
-- drop/re-add is a no-op shape on a fresh apply, since 0070 now carries the
-- corrected expression itself).
--
-- Why it matters: graph.ts computes the key as `name:` + trim+lower — a DB
-- key that didn't trim made inserts and refreshes disagree, so a re-seen
-- untrimmed subject silently skipped its refresh, and 'name:mv alpha ' vs
-- 'name:mv alpha' could still fork two rows for one vessel.

-- Drop ANY vessel_key unique constraint — a previous 0071 run's (named) or
-- the 0070 inline one (auto-named). Both, in either order: the named drop
-- first, then the definition search for whatever form remains.
alter table public.vessel_contacts drop constraint if exists vessel_contacts_tenant_vessel_key_uidx;
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.vessel_contacts'::regclass
      and pg_get_constraintdef(oid) like '%vessel_key%'
  ) then
    execute (
      select 'alter table public.vessel_contacts drop constraint ' || conname
      from pg_constraint
      where conrelid = 'public.vessel_contacts'::regclass
        and pg_get_constraintdef(oid) like '%vessel_key%'
      limit 1
    );
  end if;
end $$;

alter table public.vessel_contacts drop column if exists vessel_key;
alter table public.vessel_contacts
  add column if not exists vessel_key text generated always as (coalesce(imo::text, 'name:' || lower(btrim(coalesce(vessel_name, 'unknown'))))) stored;

alter table public.vessel_contacts
  add constraint vessel_contacts_tenant_vessel_key_uidx unique (tenant_id, vessel_key, contact_id, relation);

notify pgrst, 'reload schema';
