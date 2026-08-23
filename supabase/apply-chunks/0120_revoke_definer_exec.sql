-- 0120 — X52.3: three SECURITY DEFINER functions were executable by `anon`
-- (Supabase advisors, the 2026-08-23 ground-truth audit). A definer function
-- runs with its owner's rights, so an anon-callable one is a privilege
-- escalation door whether or not anyone has walked through it yet:
--
--   audit_log_chain()            the audit hash-chain's trigger body (0007) —
--                                a TRIGGER function: the system fires it,
--                                nobody has business calling it directly.
--   map_outbound_release_stuck   a live-only helper (no tracked migration in
--                                this repo creates it), flagged anon-executable.
--   rls_auto_enable              live-only; per the SOW it "has no business
--                                being anon-callable".
--
-- Revoked from PUBLIC as well as the named roles: Supabase's default grants
-- hand EXECUTE to PUBLIC, and `revoke … from anon` alone leaves the PUBLIC
-- grant anon INHERITS — the advisor would keep firing. (0066 set this pattern
-- for custom_access_token_hook.) Trigger firing does not check EXECUTE — the
-- system calls the function — so the audit chain is unaffected, and the only
-- writer into audit_log is the service role, whose grant stays.
--
-- The two live-only functions are revoked THROUGH THE CATALOG: their exact
-- signatures exist in production but in no tracked migration, so a bare
-- `revoke … on function name(<signature>)` would either guess the signature
-- or error outright on a database built from migrations alone. The block
-- revokes the exact identity signature of whatever is actually installed and
-- is a no-op where the function is absent. `revoke` itself is idempotent;
-- the guard keeps the FILE re-runnable anywhere.

do $$
declare
  fn record;
begin
  for fn in
    select p.oid as func_oid
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('audit_log_chain', 'map_outbound_release_stuck', 'rls_auto_enable')
  loop
    -- regprocedure renders the exact identity signature: public.name(args)
    execute format(
      'revoke execute on function %s from anon, authenticated, public',
      fn.func_oid::regprocedure
    );
  end loop;
end $$;

notify pgrst, 'reload schema';
