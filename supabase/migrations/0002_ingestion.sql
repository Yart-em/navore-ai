-- 0002: ingestion support — channel account mapping + idempotent dedup registry
-- channel_accounts: which connected Unipile account belongs to which tenant
-- ingested_events: non-partitioned dedup registry (unique provider+event id)
--   NB: dedup cannot live on messages itself — unique constraints on partitioned
--   tables must include the partition key, which makes event-id dedup impossible.

create table channel_accounts (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references tenants(id),
  provider            text not null,              -- unipile
  channel             text not null,              -- email | whatsapp | telegram
  provider_account_id text not null,              -- Unipile account id
  status              text not null default 'active',
  connected_at        timestamptz not null default now(),
  unique (provider, provider_account_id)
);
alter table channel_accounts enable row level security;
create policy tenant_isolation on channel_accounts using (tenant_id = current_tenant_id());

create table ingested_events (
  id                bigint generated always as identity primary key,
  provider          text not null,
  provider_event_id text not null,
  tenant_id         uuid,
  message_id        uuid,
  processed_at      timestamptz not null default now(),
  unique (provider, provider_event_id)
);
-- service-role only: workers write/read via service key; no tenant read policy
alter table ingested_events enable row level security;
