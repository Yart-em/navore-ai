-- 0105 — port_aliases: the desk's port vocabulary as DOCTRINE DATA, not a
-- computed heuristic. Artem 2026-08-11: the artifact's 178-port "trading
-- set" is dead as an arbiter — Datalastic routes resolve by coordinates, so
-- no baked machinery decides what a port name means. Broker shorthand
-- ("Novo" = Novorossiysk) is a curated alias, desk-editable, never a
-- tiebreak derived from the old artifact.

create table if not exists port_aliases (
  alias       text primary key,          -- normalized lowercase ("novo")
  unlocode    text not null,             -- the gazetteer code it means
  note        text,
  provenance  text not null default 'desk vocabulary (2026-08-11)',
  updated_at  timestamptz not null default now()
);

comment on table port_aliases is 'Broker shorthand → UN/LOCODE, desk-editable doctrine. resolvePlace consults it before computed matching: a curated alias outranks every heuristic, and replaces the artifact trading-set tiebreak (killed 2026-08-11 — routing is vendor-by-coordinates now).';

alter table port_aliases enable row level security;
drop policy if exists read_all on port_aliases;
create policy read_all on port_aliases for select using (auth.role() = 'authenticated');

insert into port_aliases (alias, unlocode, note) values
  ('novo', 'RUNVO', 'Novorossiysk — the universal desk shorthand; five gazetteer rows prefix-match, this is the one the desk means')
on conflict (alias) do nothing;
