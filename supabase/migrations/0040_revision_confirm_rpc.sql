-- 0040: confirm and retract a revision ATOMICALLY.
--
-- The confirm path was three statements — re-read the row, count existing
-- corrections, insert them — with no transaction around them. Two rounds of
-- review narrowed the window and neither closed it: a retract landing between
-- the re-read and the insert deletes this revision's corrections, the count then
-- reads zero, and the insert writes them back onto a revision that is now
-- retracted. Permanently, because a second retract 409s.
--
-- A narrower race is still a race. What the sequence needs is not a better
-- guard but ONE statement, so the row is locked while its teachable set is
-- written and no interleaving exists to reason about.
--
-- SECURITY DEFINER because 0025 revokes DML on `estimate_revisions` from
-- `authenticated` — the classification is what gives a row its meaning and it is
-- computed server-side. Every statement is tenant-scoped explicitly; the tenant
-- is a parameter, never `current_tenant_id()`, because the caller is the service
-- role and has already proved ownership on its own RLS-scoped client.

create or replace function confirm_estimate_revision(
  p_tenant      uuid,
  p_revision    uuid,
  p_actor       uuid,
  p_corrections jsonb            -- [{field, old_value, new_value, source}, …]
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  written integer := 0;
begin
  -- FOR UPDATE is the whole point: a concurrent retract blocks here until this
  -- transaction ends, instead of interleaving with it.
  select id, confirmed, retracted_at
    into r
    from estimate_revisions
   where id = p_revision and tenant_id = p_tenant
     for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if r.retracted_at is not null then
    return jsonb_build_object('status', 'retracted');
  end if;

  if not r.confirmed then
    update estimate_revisions
       set confirmed = true,
           confirmed_at = now(),
           confirmed_by = p_actor
     where id = p_revision and tenant_id = p_tenant;
  end if;

  -- Idempotent by construction: this revision's set is replaced, not appended,
  -- so a re-confirm cannot double-write and a retraction can withdraw exactly
  -- what a confirmation put there. The previous version counted first and
  -- inserted second, which is two statements and therefore two chances to be
  -- wrong about what is already in the table.
  delete from corrections
   where tenant_id = p_tenant
     and target_ref = 'estimate_revision:' || p_revision::text;

  if p_corrections is not null and jsonb_array_length(p_corrections) > 0 then
    insert into corrections (tenant_id, target_ref, field, old_value, new_value, source, created_by)
    select p_tenant,
           'estimate_revision:' || p_revision::text,
           c ->> 'field',
           c -> 'old_value',
           c -> 'new_value',
           c ->> 'source',
           p_actor
      from jsonb_array_elements(p_corrections) as c;
    get diagnostics written = row_count;
  end if;

  -- The caller is told which of the two it was. Reporting "confirmed" for a
  -- re-confirm would be true but useless: a desk pressing the button twice
  -- should be able to see that the second press changed nothing.
  return jsonb_build_object(
    'status', case when r.confirmed then 'already_confirmed' else 'confirmed' end,
    'corrections_written', written
  );
end;
$$;

-- REVOKE THEN GRANT, in that order and both explicit.
--
-- A function is EXECUTE-able by PUBLIC by default, so the revoke is what stops a
-- tenant JWT calling a SECURITY DEFINER routine that writes rows its own grants
-- forbid. But the revoke takes `service_role` with it — it is a distinct role,
-- not the owner — and without the grant back, the two endpoints that exist to
-- call this would both fail with "permission denied for function". Revoking
-- without granting is how a security fix becomes an outage.
revoke all on function confirm_estimate_revision(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function confirm_estimate_revision(uuid, uuid, uuid, jsonb) to service_role;

/**
 * Retraction, with the same atomicity.
 *
 * The route set `retracted_at` and then deleted the corrections in a separate
 * statement, reporting success with a warning if the delete failed — so a
 * retraction could be recorded while what it retracted kept teaching. The two
 * halves are one act and belong in one transaction.
 */
create or replace function retract_estimate_revision(
  p_tenant   uuid,
  p_revision uuid,
  p_actor    uuid,
  p_reason   text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
begin
  select id, retracted_at
    into r
    from estimate_revisions
   where id = p_revision and tenant_id = p_tenant
     for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if r.retracted_at is not null then
    return jsonb_build_object('status', 'already_retracted');
  end if;

  update estimate_revisions
     set retracted_at = now(),
         retraction_reason = p_reason,
         retracted_by = p_actor
   where id = p_revision and tenant_id = p_tenant;

  delete from corrections
   where tenant_id = p_tenant
     and target_ref = 'estimate_revision:' || p_revision::text;

  return jsonb_build_object('status', 'retracted');
end;
$$;

revoke all on function retract_estimate_revision(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function retract_estimate_revision(uuid, uuid, uuid, text) to service_role;
