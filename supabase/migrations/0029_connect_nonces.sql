-- 0029: single-use nonces for the hosted-auth callback (session `eval`).
--
-- WHY A TABLE AND NOT A SIGNED TOKEN. The first version of this feature carried
-- (tenant, provider, expiry) in an HMAC-signed state. The signature was sound
-- and the design was still wrong: a signed token says WHO a write is for, never
-- WHAT it may write, and it stays valid for its whole lifetime. The callback is
-- a PUBLIC endpoint that writes with the service-role key, so one captured or
-- derived state authorised unlimited inserts of an attacker-chosen
-- `provider_account_id` — and `lib/ingest/store.ts` resolves the owning tenant
-- of every inbound message from exactly that column. Squatting an id an unlucky
-- webhook shape produces (`lib/unipile.ts` falls back to the literal "unknown")
-- would have diverted real traffic into the squatter's tenant.
--
-- A nonce fixes the part a MAC cannot: it is consumed exactly once, by an
-- atomic conditional UPDATE, so a replay is a 401 rather than another row. It
-- also removes the state's dependence on INGEST_WEBHOOK_SECRET — a secret we
-- hand to Unipile and that gates ~25 worker routes, from which a valid state
-- for ANY tenant could be derived by anyone holding it.
--
-- Service-role only: RLS on with no policy denies every non-bypass role, which
-- is what this needs — a tenant must never read or forge another desk's nonce.
-- (`ingested_events` in 0002 uses the same shape for the same reason.)

create table if not exists connect_nonces (
  nonce       text primary key,          -- 256 bits of randomness, base64url
  tenant_id   uuid not null references tenants(id),
  provider    text not null,             -- gmail | outlook | whatsapp | telegram
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  consumed_at timestamptz                -- null until the callback burns it
);

alter table connect_nonces enable row level security;
-- `revoke all`, not just DML: the repo idiom for a service-role-only table
-- (0010 does it for audit_log). RLS-with-no-policy already denies every
-- command; the grant is belt to that braces, so a future blanket re-grant
-- cannot quietly hand a tenant read access to another desk's live nonce.
revoke all on connect_nonces from anon, authenticated;

-- Sweeping expired nonces: the callback ignores them, this keeps the table small.
create index if not exists connect_nonces_expires_idx on connect_nonces (expires_at);
