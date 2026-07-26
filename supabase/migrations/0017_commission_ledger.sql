-- 0017: commission/billing ledger (SOW F13).
-- Phase A: commission accrues per fixture, invoices group accruals, payments
-- settle invoices. Phase B: subscription fees credit future commission
-- invoices. Append-only: voids are reversal rows, never deletes. Deterministic
-- money math — no LLM anywhere near it.

create table if not exists commission_ledger (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    uuid not null references tenants(id),
  fixture_id   uuid references fixtures(id),
  kind         text not null check (kind in ('accrual','invoice','payment','credit','void')),
  amount_usd   numeric(12,2) not null,        -- signed: accrual/invoice positive, payment/credit/void negative
  basis        jsonb,                         -- {freight_usd, brokerage_pct, fixture_ref}
  status       text not null default 'posted' check (status in ('posted','invoiced','settled','void')),
  invoice_ref  text,                          -- groups accruals into one invoice
  meta         jsonb,
  created_at   timestamptz not null default now()
);
create index if not exists commission_ledger_tenant_idx on commission_ledger (tenant_id, kind, status);
create index if not exists commission_ledger_invoice_idx on commission_ledger (tenant_id, invoice_ref);
alter table commission_ledger enable row level security;
drop policy if exists tenant_isolation on commission_ledger;
create policy tenant_isolation on commission_ledger using (tenant_id = current_tenant_id());
