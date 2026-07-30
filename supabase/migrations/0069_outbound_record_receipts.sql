-- 0069: X25 — the outbound record & delivery receipts.
--
-- Three moves, one amendment:
--   1. messages grows the outbound-record columns (X25.3): any message
--      A-Navore generates is persisted in full — sent, rejected, or expired —
--      with its provider ids and generation provenance.
--   2. message_receipts (X25.4): the append-only ledger of record for
--      delivered/opened/clicked/read/bounced/failed events. The
--      outreach_log.meta.tracking rollup stays as the denormalised fast path;
--      a jsonb counter cannot be queried across rows, the folder needs that.
--   3. The consent surface (X25.7): tracking is a per-tenant setting with an
--      explicit off.
--
-- RLS mirrors 0026: tenant read-only, service-role write — a receipt feed
-- authenticated by a header that lives in request logs must never write
-- tenant-visible business state beyond its own append.

alter table messages add column if not exists outreach_id uuid references outreach_log(id);
alter table messages add column if not exists provider_ids jsonb;
alter table messages add column if not exists generated_by jsonb;
alter table messages add column if not exists edited_by_human boolean not null default false;

comment on column messages.outreach_id is 'X25.3: the outreach_log row this outbound message was generated for (null = broker sent by hand from their own client).';
comment on column messages.provider_ids is 'X25.2/X25.3: {tracking_id, provider_id, provider_immutable_id, message_id, chat_id} — mail receipts join on tracking_id, chat receipts on message_id. provider_immutable_id is the only stable handle on Outlook.';
comment on column messages.generated_by is 'X25.3: {model, prompt_version, capability, turn_id} — the X12/X21 telemetry handles, when the composer supplied them. Null means we do not know, never invented.';
comment on column messages.edited_by_human is 'X25.3: the human edited the approved draft before sending — approved-body ≠ sent-body is the most valuable training signal the system produces.';

-- The receipt route joins messages by outreach row; the ingest reconcile joins
-- by provider id (the sent-item echo). Both are sparse — partial indexes.
create index if not exists messages_outreach_idx on messages (outreach_id) where outreach_id is not null;
create index if not exists messages_provider_message_idx on messages ((provider_ids->>'message_id')) where provider_ids is not null;

-- The propose route accepted contact_id since before X25 but never stored it;
-- the send worker then re-picked "the first contact of the company", which is
-- not necessarily who the draft was written for.
alter table outreach_log add column if not exists contact_id uuid references contacts(id);
comment on column outreach_log.contact_id is 'X25.3: who the proposal addresses (0069 — null on older rows).';
comment on column outreach_log.status is 'Lifecycle: proposed → approved → sent | blocked (0001); X25.3 adds rejected and expired as terminal states so the folder can show what was never said and why; the bounty-H1 claim adds sending (approved → sending → sent — a crash-safe lease, recovered after 1h stale). No CHECK constraint by design — add states by comment, not by migration.';

create table if not exists message_receipts (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references tenants(id),
  message_id        uuid,                 -- messages.id — no FK: messages is partitioned on (id, received_at), like evidence.source_message_id
  outreach_id       uuid references outreach_log(id),
  channel           text not null,        -- email | whatsapp | linkedin | telegram | ...
  kind              text not null check (kind in ('delivered','opened','clicked','read','bounced','failed')),
  occurred_at       timestamptz not null, -- the vendor's event time
  received_at       timestamptz not null default now(), -- ours
  url               text,                 -- clicked links only
  ip                text,                 -- recipient IP — personal data (X25.7): diagnostics only,
  user_agent        text,                 --   never the market plane, never a geolocation guess, purged with the tenant
  label             text,                 -- the tracking_options.label we sent (= outreach_log.id)
  provider_event_id text not null unique  -- Unipile's event_id (mail) or synthesized msg:<message_id>:<event>:<timestamp> (messaging has no event_id)
);

comment on table message_receipts is 'X25.4: the receipt ledger of record, append-only. Honesty rules (X25.5): an open is a pixel fetch (Gmail/Apple prefetch = false positives, images-blocked = false negatives), no open is never evidence of no read; a click is materially stronger; message_read can be switched off account-wide — its absence is not evidence; receipts NEVER touch willingness, reliability, or any price — their one job is ordering the follow-up queue.';

create index if not exists message_receipts_tenant_idx on message_receipts (tenant_id, occurred_at desc);
create index if not exists message_receipts_outreach_idx on message_receipts (outreach_id) where outreach_id is not null;
create index if not exists message_receipts_message_idx on message_receipts (message_id) where message_id is not null;

alter table message_receipts enable row level security;
drop policy if exists tenant_read on message_receipts;
create policy tenant_read on message_receipts for select
  using (tenant_id = current_tenant_id());
revoke insert, update, delete on message_receipts from anon, authenticated;

alter table tenants add column if not exists tracking_enabled boolean not null default true;
comment on column tenants.tracking_enabled is 'X25.7: per-tenant consent for open/link tracking on mail Navore sends. Off = the send worker omits tracking_options ENTIRELY (never {opens:false} — an untracked message must survive at the send-worker level).';

notify pgrst, 'reload schema';
