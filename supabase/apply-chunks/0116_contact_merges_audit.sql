-- 0116: X48 species 4(c) — contact_merges, the contact-dedup audit ledger.
-- The dedup worker (/api/workers/contact-dedup) DELETES the loser rows of a
-- same-email merge; this table is what makes that auditable and REVERSIBLE
-- — the company_merges pattern (0110) at the contact level: the full loser
-- snapshots (restoration data) and the per-table repoint map (which
-- vessel_contacts / company_contacts / messages / outreach_log /
-- adjudication_records rows moved to the survivor) land BEFORE any delete.
-- Reversal: repoint every listed row back, re-insert the snapshots, stamp
-- reversed_at.

create table if not exists contact_merges (
  id              uuid primary key default gen_random_uuid(),
  tenant_id       uuid not null references tenants(id),
  survivor_id     uuid not null,          -- no FK: the survivor may itself be merged later
  loser_ids       uuid[] not null,
  repoint_map     jsonb not null,         -- {table: {column, count, ids}} — every moved reference, the reversal instrument
  loser_snapshot  jsonb not null,         -- the full loser contact rows pre-merge — restoration data
  created_at      timestamptz not null default now(),
  reversed_at     timestamptz             -- a reversal stamps this; the row is never deleted
);

comment on table contact_merges is 'X48 species 4(c): the contact-dedup merge ledger. One row per same-email merge (the named-collision shared_desk guard merges nothing and needs none). loser_snapshot + repoint_map are the reversal instrument.';

create index if not exists contact_merges_tenant_idx on contact_merges (tenant_id, created_at desc);

-- tenant-scoped read (the 0110 company_merges precedent — the snapshots are
-- contact PII, readable by the desk that owns them); only the service role
-- writes (the dedup worker), so insert/update/delete revoke from both roles.
alter table contact_merges enable row level security;
drop policy if exists tenant_read on contact_merges;
create policy tenant_read on contact_merges for select
  using (tenant_id = current_tenant_id());
revoke insert, update, delete on contact_merges from anon, authenticated;

notify pgrst, 'reload schema';
