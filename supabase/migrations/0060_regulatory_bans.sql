-- 0060: regulatory_bans — the Paris MoU banned-ships list (X17.1), fetched
-- and refreshed by the news worker through the untrusted lane. Public and
-- small by design; rows are the CURRENT list as of last refresh, with
-- provenance on every row.

create table if not exists regulatory_bans (
  imo         bigint primary key,
  source      text not null default 'paris_mou',
  listed_at   date,
  fetched_at  timestamptz not null default now()
);

alter table regulatory_bans enable row level security;
drop policy if exists read_all on regulatory_bans;
create policy read_all on regulatory_bans for select using (auth.role() = 'authenticated');

comment on table regulatory_bans is 'X17.1: the current Paris MoU banned-ships list as last fetched. A vessel on it is filtered from EU-range matching with the rule named — never a silent drop.';
