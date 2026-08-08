-- 0097 — X43: the reasoning layer over the deterministic instruments.
--
-- Two things the loop needs that the schema did not hold:
--   1. stage_outcomes kinds for the thinking itself. X43.3 rule 3: "every
--      reasoning step is a stage outcome — citable, replayable, ops-countable.
--      The thinking is audit trail." The CHECK constraint listed 8 kinds and
--      neither verdict was among them, so the loop could not persist a thought.
--   2. risk_areas as DATA (X43.4b.1): the gate's recognition step joins the
--      order against curated areas — "each row named, dated, provenance'd, the
--      sweep-geometry pattern applied to risk" — instead of a code constant.

alter table stage_outcomes drop constraint if exists stage_outcomes_kind_ck;
alter table stage_outcomes add constraint stage_outcomes_kind_ck
  check (kind in (
    'retrieval_plan', 'context_pack', 'engine_run', 'candidate_set',
    'leverage_read', 'strategy', 'draft', 'turn_usage',
    -- X43.3.4: the sufficiency verdict that decides whether the loop turns again
    'sufficiency_verdict',
    -- X43.4a: one per vessel — hypothesis, cited evidence, laycan judgment, tier
    'behavior_verdict',
    -- X43.3.1: the operational end-goal, stated before planning and correctable
    'stated_goal'
  ));

create table if not exists risk_areas (
  key          text primary key,              -- 'russia' | 'goa' | 'yemen' | …
  kind         text not null check (kind in ('war', 'piracy', 'sanctions', 'other')),
  display      text not null,
  -- the bounding boxes the deterministic gate scans (same shape as x40-config)
  boxes        jsonb not null default '[]',
  -- ports/countries whose mention alone touches the area
  port_tokens  text[] not null default '{}',
  -- routing corridor flags that imply a transit leg
  corridors    text[] not null default '{}',
  window_months int not null default 12,      -- the default evidence window
  provenance   text not null,                 -- WHY this row exists, dated
  effective_from date not null default current_date,
  active       boolean not null default true,
  updated_at   timestamptz not null default now()
);
comment on table risk_areas is 'X43.4b.1: risk recognition is a reasoning step over DATA, not a constant. Each row named, dated and provenance''d so the world can move without a deploy.';

alter table risk_areas enable row level security;
drop policy if exists read_all on risk_areas;
create policy read_all on risk_areas for select using (auth.role() = 'authenticated');
revoke insert, update, delete on risk_areas from anon, authenticated;

insert into risk_areas (key, kind, display, port_tokens, corridors, window_months, provenance) values
  ('russia', 'war', 'Russia / Ukraine waters',
   array['tuapse','novorossiysk','taman','kavkaz','rostov','azov','yeysk','temryuk','odesa','odessa','chornomorsk','pivdennyi','yuzhny','mykolaiv','kherson'],
   array['black_sea'], 12,
   'X40.5c war-risk area; JWC listed since 2022-02. Calling is the shipowner''s decision, taken once and borne fleet-wide (X43.4b.4).'),
  ('goa', 'piracy', 'Gulf of Aden / southern Red Sea',
   array['aden','djibouti','hodeidah','mokha','assab','massawa'],
   array['red_sea','bab_el_mandeb'], 12,
   'X40.5c piracy/attack area; the GOA gate that emptied the Jorf Lasfar board (X42.33q) reads this row.'),
  ('yemen', 'war', 'Yemen ports',
   array['saleef','hodeidah','aden','mokha','ras isa'],
   array['red_sea'], 12,
   'X40.5c: Yemeni port calls are a distinct willingness decision from a Red Sea transit.')
on conflict (key) do nothing;

notify pgrst, 'reload schema';
