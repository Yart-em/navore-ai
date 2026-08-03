-- 0078: X40.11/X40.12 — the enrichment adjudication plane.
--
-- Every enrichment batch is adjudicated BEFORE ingestion (the K3 sentinel
-- over the whole batch, the DeepSeek screen per record BEFORE any vendor
-- spend), every per-record verdict is quotable in /ops, and every proposed
-- rule lands in a review queue with its seed case — the ratchet IS the
-- deliverable (X40.11c).

-- ─── adjudication_batches: one row per enrichment batch ───
create table if not exists adjudication_batches (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  created_at    timestamptz not null default now(),
  state         text not null default 'running',  -- running | vendor_pending | adjudicated | ingested | failed
  coverage      jsonb not null default '[]',      -- per company: {company_id, name, domain?, lead_finder, leads_found, people_after_filter}
  spend         jsonb not null default '{}',      -- {requests_screened_out, requests_submitted, vendor_batch_id, note}
  stats         jsonb not null default '{}',      -- {deterministic_reject, screen_hold, k3_accept, k3_quarantine, k3_reject, ingested}
  note          text
);
comment on table adjudication_batches is 'X40.12c.2/X40.11f.6: discovery coverage per company and vendor spend per batch — a company with a domain and no Lead Finder attempt is a defect, and the pre-submission gate''s saving is measurable.';
create index if not exists adjudication_batches_tenant_idx on adjudication_batches (tenant_id, created_at desc);

-- ─── adjudication_records: the per-record verdict trail (X40.11f.2) ───
create table if not exists adjudication_records (
  id            bigint generated always as identity primary key,
  batch_id      uuid not null references adjudication_batches(id) on delete cascade,
  tenant_id     uuid not null references tenants(id),
  record        jsonb not null,                   -- the candidate person/address as produced by the lane
  provenance    jsonb not null default '{}',      -- per-field sources: name_source, domain_source, linkedin_source
  deterministic jsonb not null default '{}',      -- {verdict, reasons[]} — ran FIRST, its verdicts are in the models'' input (X40.11f.4)
  screen        jsonb,                            -- DeepSeek pre-submission: {verdict, reason, model_id} — null when the deterministic layer already rejected
  k3            jsonb,                            -- K3 pre-ingestion: {verdict, reason, proposed_rule?, model_id} — null until adjudicated
  final         text,                             -- ingested | ingested_duplicate | quarantined | rejected | held_no_channel | error — the lane''s disposition
  contact_id    uuid references contacts(id) on delete set null, -- the trail outlives the contact (a delete nulls the link, it never blocks)
  created_at    timestamptz not null default now()
);
comment on table adjudication_records is 'X40.11f.2: no batch reaches ingestion without an adjudication verdict per record, quotable in /ops. The verdict can only demote — a confirmation tier is NEVER set from it (X40.11d, by construction).';
create index if not exists adjudication_records_batch_idx on adjudication_records (batch_id);
create index if not exists adjudication_records_tenant_idx on adjudication_records (tenant_id, created_at desc);

-- ─── rule_review_queue: the ratchet (X40.11c) ───
create table if not exists rule_review_queue (
  id                bigint generated always as identity primary key,
  tenant_id         uuid not null references tenants(id),
  rule_text         text not null,                -- the proposed deterministic rule, in the form the code layer can absorb
  seed_case         jsonb not null,               -- the record(s) that evidenced the class — attached forever
  status            text not null default 'pending',  -- pending | accepted | rejected
  proposed_count    int not null default 1,
  escalated         boolean not null default false,   -- proposed twice without a human decision (X40.11c)
  first_proposed_at timestamptz not null default now(),
  last_proposed_at  timestamptz not null default now(),
  decided_at        timestamptz,
  decided_by        text,
  unique (tenant_id, rule_text)
);
comment on table rule_review_queue is 'X40.11c: every reject/quarantine carrying a proposed rule lands here with its seed case; an accepted rule becomes deterministic and its seed case a test fixture — the eval set grows monotonically. proposed twice undecided → escalated.';

alter table adjudication_batches enable row level security;
alter table adjudication_records enable row level security;
alter table rule_review_queue enable row level security;

drop policy if exists tenant_read on adjudication_batches;
create policy tenant_read on adjudication_batches for select using (tenant_id = current_tenant_id());
drop policy if exists tenant_read on adjudication_records;
create policy tenant_read on adjudication_records for select using (tenant_id = current_tenant_id());
drop policy if exists tenant_read on rule_review_queue;
create policy tenant_read on rule_review_queue for select using (tenant_id = current_tenant_id());

revoke insert, update, delete on adjudication_batches from anon, authenticated;
revoke insert, update, delete on adjudication_records from anon, authenticated;
revoke insert, update, delete on rule_review_queue from anon, authenticated;

notify pgrst, 'reload schema';
