-- 0034: the cargo plane (Market-Execution-SOW X3.1) — open_cargo_current, the
-- mirror of open_tonnage_current, fed by cargo_order evidence faceted by STEM
-- identity (cargoKey: commodity × qty band × route × laycan — keying by
-- commodity alone would conflate every stem of that commodity). Plus the
-- outcome-ledger kind that lets cargo candidates ride the same
-- matching_runs/matching_candidates machinery (X3.4).

create or replace view open_cargo_current as
select f.tenant_id, f.subject_key, f.fact_type, f.combined_confidence,
       decayed_score(f.combined_confidence,
         coalesce(effective_half_life_hours(f.market_cell_id), 96),
         now() - f.window_to) as current_score,
       f.n_logical_sources, f.n_evidence,
       f.window_from, f.window_to as last_seen_at
from evidence_facets f
where f.fact_type = 'cargo_order'
  and f.window_to > now() - interval '5 days';

-- The X9 linter rule, dogfooded: every create-or-replace view re-asserts
-- security_invoker in the SAME migration, or the read API silently reads as
-- owner (the 0004→0009 incident this rule now closes structurally).
alter view open_cargo_current set (security_invoker = true);

-- X3.4: outcome ledger mirrored — cargo candidates are proposed/pursued/
-- ignored/fixed against reality exactly like vessel candidates.
alter table matching_candidates add column if not exists kind text not null default 'vessel';

comment on column matching_candidates.kind is
  'vessel (F4 funnel) | cargo (X3 inverse funnel). Same outcome ledger, both '
  'directions measured against reality.';
