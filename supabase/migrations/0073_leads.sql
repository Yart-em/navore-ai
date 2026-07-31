-- 0073: leads — contact requests from the marketing landing's pricing popup.
--
-- WHY THIS SHAPE
-- A pricing click is a buying signal with a plan attached, so `plan` is
-- required and constrained: the form has no message field on purpose — the
-- plan choice IS the message. Phone is the primary callback channel in this
-- market (WhatsApp/phone-first desks); email is corporate-only, enforced in
-- /api/leads BEFORE insert, so no freemail ever lands here.
--
-- ACCESS MODEL
-- Written only by /api/leads through the service role. Nothing in the product
-- reads it back — the table is enable-and-lock: RLS on, zero policies, no
-- grants. Leads are reviewed from the Supabase dashboard until a CRM lane
-- exists; when one does, it reads as service role too.

create table if not exists leads (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  plan       text not null check (plan in ('monthly', 'yearly')),
  name       text not null,
  company    text not null,
  phone      text not null,  -- full international: UI country-code pick + national number, composed client-side, validated server-side
  email      text not null,  -- corporate only; freemail is rejected in /api/leads and never stored
  source     text not null default 'landing-pricing'
);

comment on table leads is '0073: pricing-page contact requests (plan, name, company, phone, corporate email). Server-write only via /api/leads; RLS locked, no read policies — review from the dashboard.';
comment on column leads.source is 'Which surface asked: landing-pricing for the popup; future surfaces get their own value, never a boolean.';

alter table leads enable row level security;
revoke all on leads from anon, authenticated;

notify pgrst, 'reload schema';
