-- 0066: the custom access token hook — tenant_id (+ desk_id) into the JWT.
--
-- The whole RLS plane keys off `current_tenant_id()` = `auth.jwt()->>'tenant_id'`
-- (0001), and Supabase does not add that claim by default — every signed-in
-- call 403'd with "token has no tenant_id claim" (the WhatsApp/connect incident,
-- 2026-07-29). This function is the documented Supabase hook shape: at token
-- issue/refresh it looks up the user's tenant from public.users and stamps
-- the claims. Provisioned users get the claim on their NEXT token refresh —
-- no re-migration of anything else.
--
-- DEPLOYMENT STEP (dashboard, cannot be scripted): Authentication → Hooks →
-- "Custom Access Token" → select `public.custom_access_token_hook`.

create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
security definer
-- Supabase's own hardening requirement: a security-definer function must pin
-- its search path or a caller-controlled search_path can shadow public.users
set search_path = public
as $$
declare
  claims jsonb;
  u record;
begin
  select tenant_id, desk_id into u
  from public.users
  where id = (event->>'user_id')::uuid;

  claims := event->'claims';
  if u.tenant_id is not null then
    claims := jsonb_set(claims, '{tenant_id}', to_jsonb(u.tenant_id::text), true);
  end if;
  if u.desk_id is not null then
    claims := jsonb_set(claims, '{desk_id}', to_jsonb(u.desk_id::text), true);
  end if;
  return jsonb_set(event, '{claims}', claims, true);
end;
$$;

-- The hook is execute-for-auth-admin ONLY: anyone else who can call it can
-- mint themselves a claim set (Supabase's documented grant pattern).
revoke execute on function public.custom_access_token_hook(jsonb) from authenticated, anon, public;
grant execute on function public.custom_access_token_hook(jsonb) to supabase_auth_admin;

comment on function public.custom_access_token_hook(jsonb) is 'Stamps tenant_id (+ desk_id) from public.users into the JWT at issue/refresh — 0001 current_tenant_id() reads exactly this claim. Register it in the Supabase dashboard (Authentication → Hooks → Custom Access Token) or every read 403s.';

notify pgrst, 'reload schema';
