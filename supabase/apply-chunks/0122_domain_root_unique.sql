-- 0122 — X52.6: the `companies.domain` ratchet. The unique index lands ONLY
-- in the window the merge backlog reaches zero — never as an abort.
--
-- The 2026-08-23 audit counted 23 duplicate non-null `domain` groups (up from
-- 16 at X46.5): the backlog is growing faster than merges run, and every new
-- duplicate makes the eventual sweep bigger. This migration is the other half
-- of the fix — the RATCHET that stops regrowth once
-- tools/merge-domain-backlog.ts has run the backlog to zero:
--
--   select domain from companies where domain is not null
--    group by domain having count(*) > 1   --   → zero groups, then this file
--                                           --     creates the indexes on
--                                           --     its next apply.
--
-- THE RULE: the constraint is the ratchet; it lands the same window the
-- backlog reaches zero. Both creations below are GUARDED: while any
-- duplicate group remains, the block raises a WARNING naming the count and
-- does NOTHING else — the pending-file doctrine is that a paste never rolls
-- back, so a blocked ratchet is a warning, never an abort. Re-applying this
-- file after the backlog clears creates the indexes then; that re-apply IS
-- the landing.
--
-- THE SHAPE: both indexes are per-TENANT ((tenant_id, domain_root) /
-- (tenant_id, domain)). The book is per-tenant — attachCompany's X46.5 rungs
-- match within one tenant's book, the merge instrument repoints within one
-- tenant, and two desks of DIFFERENT tenants both holding gmzhellas.com is
-- legitimate. A cross-tenant unique would make the second tenant's book
-- unwritable. On today's single-tenant book this is identical to the audit's
-- global query.
--
--   - companies_domain_root_uidx on (tenant_id, domain_root) — the X52.6
--     ratchet on 0079's root column. Partial (domain_root is not null): the
--     freemail/no-domain lane carries NULL roots, and NULLs never collide.
--     Guarded: duplicate (tenant_id, domain_root) groups → WARNING, no index.
--   - companies_domain_uidx on (tenant_id, domain) — the exact-domain rung's
--     own constraint. Dupes exist TODAY (the 23 above), so this guard fires
--     the same WARNING on this paste — stated plainly so nobody reads the
--     warning as a failure: THE INDEX IS SUPPOSED TO WAIT.
--
-- domain_root is 0079's column — committed to prod, and 0110 names it. Both
-- guards no-op on a database without the column? NO — plain SQL would error.
-- The blocks below therefore check the column exists first and skip with a
-- NOTICE where it does not (a migrations-only build has no 0079 shape until
-- that file lands; the pending-file doctrine again: warn, never abort).

do $$
declare
  dup_groups integer;
begin
  -- ── domain_root: the X52.6 ratchet ──
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'companies' and column_name = 'domain_root'
  ) then
    select count(*) into dup_groups from (
      select 1 from companies
      where domain_root is not null
      group by tenant_id, domain_root
      having count(*) > 1
    ) g;
    if dup_groups = 0 then
      create unique index if not exists companies_domain_root_uidx
        on companies (tenant_id, domain_root) where domain_root is not null;
    else
      raise warning 'X52.6: companies_domain_root_uidx NOT created — % duplicate (tenant_id, domain_root) group(s) remain. Run tools/merge-domain-backlog.ts --write; this index lands on the re-apply in the same window the backlog reaches zero (the ratchet, not an error)', dup_groups;
    end if;
  else
    raise notice 'X52.6: companies.domain_root is absent on this database (0079''s shape) — the domain_root ratchet is skipped here, not failed';
  end if;

  -- ── domain: the exact-domain rung's constraint, guarded identically ──
  select count(*) into dup_groups from (
    select 1 from companies
    where domain is not null
    group by tenant_id, domain
    having count(*) > 1
  ) g;
  if dup_groups = 0 then
    create unique index if not exists companies_domain_uidx
      on companies (tenant_id, domain) where domain is not null;
  else
    raise warning 'X52.6: companies_domain_uidx NOT created — % duplicate (tenant_id, domain) group(s) remain (23 at the 2026-08-23 audit). Same ratchet: the backlog goes to zero first, this index lands on the re-apply in that window', dup_groups;
  end if;
end $$;
