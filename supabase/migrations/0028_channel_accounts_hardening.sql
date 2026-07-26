-- 0028: `channel_accounts` is the tenant-resolution table — make it read-only
-- to tenants (session `eval`, 2026-07-26, shipping the connection front door).
--
-- 0026 swept thirty tables for the "bare `for all using (tenant_id = ...)`
-- scopes ROWS but not COLUMNS, and PostgREST is a parallel door" pattern.
-- `channel_accounts` was not among them, and it is the one table where that
-- pattern is not merely a write bug but a CROSS-TENANT READ primitive:
--
--   `lib/ingest/store.ts:32` resolves the owning tenant of every inbound
--   message by looking up (provider='unipile', provider_account_id) and taking
--   whatever `tenant_id` it finds. The unique key is GLOBAL, not per-tenant.
--   So an authenticated user of tenant A could PostgREST-insert
--   ('unipile', '<the account id a rival is about to connect>') against their
--   own tenant_id — a row that passes `tenant_id = current_tenant_id()` — and
--   pre-claim it. When the rival then connects, their hosted-auth callback hits
--   the unique violation, is treated as an already-connected account, and every
--   message that mailbox receives resolves to the attacker's tenant and lands
--   in their inbox. No policy is violated at any step.
--
-- Harmless while nothing could connect. `app/api/accounts/connect` changes that,
-- so the grant closes in the same commit that opens the door.
--
-- Every write to this table goes through `supabaseAdmin()` (the hosted-auth
-- callback inserts; /api/accounts DELETE revokes), and the service role bypasses
-- grants, so revoking DML breaks no shipped path. The SELECT policy is what the
-- connection page reads through, and it is preserved unchanged.

drop policy if exists tenant_isolation on channel_accounts;
drop policy if exists tenant_read on channel_accounts;
create policy tenant_read on channel_accounts
  for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on channel_accounts from anon, authenticated;

-- `ingested_events` is defence in depth, NOT a live hole — stated precisely
-- because HANDOFF is four sessions' shared threat model and an inflated claim
-- here becomes someone else's false alarm. 0002 enables RLS on it and writes no
-- policy at all, and RLS-with-no-policy default-denies every command for
-- non-bypass roles, INSERT included. So the dedup-poisoning attack (claim an
-- event id before the real delivery and the message is silently dropped) was
-- never reachable through PostgREST. The revoke closes the grant anyway, in the
-- repo's own idiom for service-role-only tables (`revoke all`, as 0010 does for
-- audit_log), so that a future blanket re-grant does not open it.
revoke all on ingested_events from anon, authenticated;
