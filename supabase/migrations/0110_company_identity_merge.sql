-- 0110: X46.5 (+addendum) — company identity: the SQL-side dedupe rungs, the
-- honest domain-only row, and the merge audit.
--
-- attachCompany matched in JS over a limit(1000) UNORDERED window of the
-- tenant book — on a 2,813-row book ~64% of it was invisible to the dedupe
-- check on every call (the GMZ triple: one counterparty as three rows, the
-- domain on one, the vessel links on another, most contacts on the third).
-- The rungs now resolve in SQL against the WHOLE book, on this file's
-- columns and indexes:
--   rung 1  co:imo     (0077's companies.company_imo)
--   rung 2  co:domain  (0077's companies.domain — the X39.1 rung attachCompany
--                       never consulted)
--   rung 3  co:name    (name_normalized, below)
--
-- The exact `domain` column is the identity-grade rung: 0079's domain_root
-- collapses subdomains, and a shared root is a merge-queue CANDIDATE, not an
-- identity (X39.3, 0079's own comment). The co:domain rung therefore matches
-- the verified domain exactly, the same key companyKey() mints.

-- ─── the normalized-name rung ───
-- The SQL mirror of lib/companies/identity.ts normalizeCompanyName. The two
-- are written side by side and MUST drift together (0071's btrim lesson: a
-- mirror that diverges breaks joins silently). One documented approximation:
-- NFKD + combining-mark strip is approximated by unaccent — exotic letters
-- without an unaccent mapping (ø, đ) fold differently; those pairs belong to
-- the merge queue, never to a silent join, per X39.1.
create extension if not exists unaccent with schema extensions;

create or replace function normalize_company_name(raw text) returns text
language sql stable as $$
  select coalesce((
    select string_agg(w, ' ')
    from unnest(string_to_array(
           btrim(regexp_replace(
             lower(extensions.unaccent(translate(coalesce(raw, ''), 'ı', 'i'))),
             '\s+', ' ', 'g')),
           ' ')) as w
    where translate(w, '.,', '') <> all (array[
      'ltd','limited','llc','inc','gmbh','sarl','sa','spa','bv','b.v',
      'as','a.s','co','company','corp','corporation','denizcilik','shipping',
      'deniz','sanayi','ticaret','ve','ve ticaret','sirketi','ltdsti','sro',
      'ooo','pte','pty','ab','oy','sia','ou','kft','doo','d.o.o','srl'
    ])
  ), '')
$$;

comment on function normalize_company_name(text) is 'X39.6/X46.5: the SQL mirror of lib/companies/identity.ts normalizeCompanyName — one normalizer everywhere, or the join lies.';

alter table companies add column if not exists name_normalized text;
comment on column companies.name_normalized is 'X46.5: the co:name rung key, maintained by trigger on EVERY write path (a row written without it is invisible to the dedupe rung — the limit(1000) defect in column form).';

-- backfill the existing book, then keep the column in step at the DB level so
-- no write path (attachCompany, partner-import, MCP, SQL by hand) can mint a
-- row the name rung cannot see
update companies set name_normalized = normalize_company_name(name)
  where name is not null and name_normalized is null;

create or replace function companies_name_normalized_touch() returns trigger
language plpgsql as $$
begin
  new.name_normalized := case when new.name is null then null else normalize_company_name(new.name) end;
  return new;
end $$;

drop trigger if exists companies_name_normalized_trg on companies;
create trigger companies_name_normalized_trg
  before insert or update of name on companies
  for each row execute function companies_name_normalized_touch();

create index if not exists companies_name_normalized_idx on companies (tenant_id, name_normalized) where name_normalized is not null;
create index if not exists companies_domain_idx on companies (tenant_id, domain) where domain is not null;
create index if not exists companies_imo_idx on companies (tenant_id, company_imo) where company_imo is not null;

-- ─── the honest domain-only row (X46.5 defect 3) ───
-- A domain with no resolved name writes name = null + domain, NEVER the
-- domain as the company name. companies.name was born NOT NULL in 0001;
-- null is now the honest shape of "the same company, awaiting a name".
alter table companies alter column name drop not null;

-- ─── the merge audit (X46.5 addendum) ───
-- merge_companies() deletes the loser rows; this table is what makes that
-- auditable and REVERSIBLE: the full loser snapshots, the per-table repoint
-- map (which rows moved where), and the fields filled on the survivor.
create table if not exists company_merges (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants(id),
  survivor_id      uuid not null,          -- no FK: losers are deleted, and the survivor may itself be merged later
  loser_ids        uuid[] not null,
  loser_snapshots  jsonb not null,         -- the full loser company rows pre-merge — restoration data
  repoint_map      jsonb not null,         -- {table: {column, count, ids}} — every moved reference, the reversal instrument
  filled_fields    jsonb not null,         -- {column: {from_loser, value}} — survivor NULLs filled, never overwrites
  aliases_added    jsonb not null,         -- loser names folded into company_aliases
  rationale        text not null,          -- why this survivor (vessel links > company_imo > most contacts)
  decided_by       text not null,          -- worker | human | backfill
  created_at       timestamptz not null default now(),
  reversed_at      timestamptz             -- a reversal stamps this; the row is never deleted
);

comment on table company_merges is 'X46.5 addendum: the merge ledger. repoint_map + loser_snapshots are the reversal instrument — repoint every listed row back, restore the loser rows, null the fields filled_fields names, stamp reversed_at.';

create index if not exists company_merges_tenant_idx on company_merges (tenant_id, created_at desc);

alter table company_merges enable row level security;
drop policy if exists tenant_read on company_merges;
create policy tenant_read on company_merges for select
  using (tenant_id = current_tenant_id());
revoke insert, update, delete on company_merges from anon, authenticated;

notify pgrst, 'reload schema';
