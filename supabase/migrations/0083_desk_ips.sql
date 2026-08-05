-- 0083: X25.8 — the desk-IP set for the two-IP open rule.
--
-- The desk opens its own mail (every outbound CCs chartering@thenavore.com),
-- so a raw open count is ~100% and means nothing. desk_ips is the learned set
-- of self-open IPs (the CC-copy opens arrive minutes after send, same IPs
-- daily); the rollup reads it to compute real_open = any open from a
-- non-desk, non-machine IP, alongside the conservative two-distinct-IP floor.

create table if not exists desk_ips (
  id          bigint generated always as identity primary key,
  tenant_id   uuid not null references tenants(id),
  ip          text not null,
  learned_at  timestamptz not null default now(),
  evidence    text,                    -- 'cc-open within 10 min of send, N distinct sends'
  unique (tenant_id, ip)
);
comment on table desk_ips is 'X25.8: the desk''s self-open IPs, learned from CC-copy opens (minutes after send, same IPs daily). A desk self-open alone never counts as engagement.';

alter table desk_ips enable row level security;
drop policy if exists tenant_read on desk_ips;
create policy tenant_read on desk_ips for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on desk_ips from anon, authenticated;

notify pgrst, 'reload schema';
