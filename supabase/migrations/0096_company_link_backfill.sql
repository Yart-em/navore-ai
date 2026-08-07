-- 0096 — X42.33(s): COMPANY-LINK BACKFILL FOR THE EXISTING BOOK.
--
-- X42.15(d) stopped NEW stubs; nothing ever repaired the stock. The desk's
-- best lane — interbulkshipping.in, 2,294 messages — is still a contact with
-- company_id null. This migration gives the backfill worker two things:
--
--   1. desk_questions — a stub above the traffic threshold that CANNOT be
--      linked raises an ASK rather than staying silent. Silence is what let
--      the biggest lane in the book sit unlinked for months.
--   2. company_link_backlog() — the ordering query. Message volume lives in
--      messages.sender (0070), so the ranking is an aggregate; doing it in
--      the client would mean pulling the whole message table across the wire.

create table if not exists desk_questions (
  id            bigint generated always as identity primary key,
  tenant_id     uuid not null references tenants(id),
  kind          text not null,                    -- 'company_link' | …
  subject       text not null,                    -- the thing asked about (a domain, a name)
  question      text not null,                    -- the ask, in the desk's language
  evidence      jsonb not null default '{}',      -- what the worker saw — attached forever
  status        text not null default 'open',     -- open | answered | dismissed
  first_raised_at timestamptz not null default now(),
  last_raised_at  timestamptz not null default now(),
  raised_count  int not null default 1,
  answered_at   timestamptz,
  answered_by   text,
  unique (tenant_id, kind, subject)
);
comment on table desk_questions is 'X42.33(s): what a worker could not resolve and a human can. A repeat raise bumps raised_count and last_raised_at — never a duplicate row, never a silent drop.';

alter table desk_questions enable row level security;
drop policy if exists tenant_read on desk_questions;
create policy tenant_read on desk_questions for select using (tenant_id = current_tenant_id());
revoke insert, update, delete on desk_questions from anon, authenticated;

-- The backlog, ordered by the traffic the desk actually carries with them.
-- messages.contact_id is not populated for this corpus, so messages.sender
-- (0070) is the honest join. TWO volumes come back from ONE scan, because
-- they answer different questions and confusing them is a real defect:
--
--   msgs     — the DOMAIN's traffic. This is the LANE's size, and it is what
--              the SOW means by "Interbulk, 2,296 messages": one company,
--              several people. It is the right ranking key for a company.
--   own_msgs — this ADDRESS's own traffic. On a shared domain the domain
--              total says nothing about the person: every gmail.com contact
--              would otherwise inherit gmail's aggregate (93 here) and cross
--              the desk-question threshold, burying the desk in asks about
--              people who sent one message.
--
-- The caller ranks on msgs and judges freemail contacts on own_msgs.
create or replace function company_link_backlog(p_tenant uuid, p_limit int default 200)
returns table (
  contact_id uuid,
  contact_name text,
  domains text[],
  msgs bigint,
  own_msgs bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  with addr_vol as (
    select lower(m.sender) as addr,
           lower(split_part(m.sender, '@', 2)) as domain,
           count(*) as n
    from messages m
    where m.tenant_id = p_tenant and m.sender like '%@%'
    group by 1, 2
  ),
  domain_vol as (
    select domain, sum(n) as n from addr_vol group by 1
  ),
  contact_addr as (
    select c.id, c.name,
           lower(e->>'v') as addr,
           lower(split_part(e->>'v', '@', 2)) as domain
    from contacts c
    cross join lateral jsonb_array_elements(coalesce(c.channel_ids->'email', '[]'::jsonb)) e
    where c.tenant_id = p_tenant
      and c.company_id is null
      and (e->>'v') like '%@%'
  )
  select ca.id,
         max(ca.name),
         array_agg(distinct ca.domain),
         -- the BIGGEST domain, never the sum: a personal gmail alongside the
         -- company address must not inflate the lane
         coalesce(max(dv.n), 0)::bigint as msgs,
         coalesce(sum(av.n), 0)::bigint as own_msgs
  from contact_addr ca
  left join domain_vol dv on dv.domain = ca.domain
  left join addr_vol av on av.addr = ca.addr
  group by ca.id
  order by msgs desc, own_msgs desc, ca.id
  limit greatest(p_limit, 0);
$$;
comment on function company_link_backlog is 'X42.33(s): unlinked contacts ordered by lane size. msgs = the DOMAIN traffic (the lane, e.g. Interbulk 2,294 across several people); own_msgs = this address own traffic. Rank company lanes on msgs, judge a freemail contact on own_msgs — a shared domain aggregate is not one person volume.';

notify pgrst, 'reload schema';

-- Raising a question must be an INCREMENT, not an overwrite. An upsert
-- cannot read the row it is replacing, so raised_count would sit at 1
-- forever and "asked three weeks running" — the signal that tells a desk
-- this one is not going away — would never appear.
create or replace function raise_desk_question(
  p_tenant uuid, p_kind text, p_subject text, p_question text, p_evidence jsonb default '{}'
) returns void
language sql
security invoker
set search_path = public
as $$
  insert into desk_questions (tenant_id, kind, subject, question, evidence)
  values (p_tenant, p_kind, p_subject, p_question, p_evidence)
  on conflict (tenant_id, kind, subject) do update
    set question      = excluded.question,
        evidence      = excluded.evidence,
        last_raised_at = now(),
        raised_count  = desk_questions.raised_count + 1,
        -- an ANSWERED question that recurs is open again: the answer did not
        -- hold, and silently leaving it closed is the same failure as never
        -- asking (status stays 'dismissed' when a human dismissed it on purpose)
        status        = case when desk_questions.status = 'answered' then 'open' else desk_questions.status end;
$$;
comment on function raise_desk_question is 'X42.33(s): idempotent ask. First raise inserts; every repeat increments raised_count and re-opens a question whose previous answer did not hold. A dismissed question stays dismissed.';

notify pgrst, 'reload schema';
