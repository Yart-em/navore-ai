-- Did every migration land? Returns ONLY missing objects.
-- An empty result = everything applied. Non-empty = that object never got created.
with expected(mig, kind, name) as (values
  ('0001','table','tenants'),
  ('0001','table','desks'),
  ('0001','table','users'),
  ('0001','table','vessels'),
  ('0001','table','vessel_aliases'),
  ('0001','table','regions'),
  ('0001','table','ports'),
  ('0001','table','routes'),
  ('0001','table','port_context'),
  ('0001','table','route_risk_events'),
  ('0001','table','market_cells'),
  ('0001','table','insurance_context'),
  ('0001','table','vessel_positions'),
  ('0001','table','companies'),
  ('0001','table','contacts'),
  ('0001','table','messages'),
  ('0001','table','logical_sources'),
  ('0001','table','evidence'),
  ('0001','table','cargo_orders'),
  ('0001','table','negotiations'),
  ('0001','table','estimates'),
  ('0001','table','fixtures'),
  ('0001','table','corrections'),
  ('0001','table','client_profiles'),
  ('0001','table','relationship_notes'),
  ('0001','table','outreach_log'),
  ('0001','table','sof_documents'),
  ('0001','table','laytime_calcs'),
  ('0001','table','cp_clauses'),
  ('0001','table','audit_log'),
  ('0001','table','market_observations'),
  ('0001','table','market_index_snapshots'),
  ('0001','table','demand_snapshots'),
  ('0001','table','signal_snapshots'),
  ('0001','table','sensitivity_models'),
  ('0001','table','golden_sets'),
  ('0001','table','golden_cases'),
  ('0001','table','eval_runs'),
  ('0001','table','eval_case_results'),
  ('0001','table','if'),
  ('0001','function','current_tenant_id'),
  ('0001','function','current_desk_id'),
  ('0002','table','channel_accounts'),
  ('0002','table','ingested_events'),
  ('0029','table','connect_nonces'),
  ('0004','table','evidence_facets'),
  ('0004','view','open_tonnage_current'),
  ('0004','function','decayed_score'),
  ('0004','function','effective_half_life_hours'),
  ('0006','table','extraction_runs'),
  ('0006','table','unassigned_events'),
  ('0007','function','audit_log_chain'),
  ('0007','function','audit_log_verify'),
  ('0008','table','fixture_detection_runs'),
  ('0009','view','market_cell_lanes'),
  ('0010','table','chat_threads'),
  ('0010','table','chat_messages'),
  ('0010','table','thread_state'),
  ('0010','table','stage_outcomes'),
  ('0010','table','context_assemblies'),
  ('0010','table','chat_messages_default'),
  ('0010','function','thread_state_append_only'),
  ('0011','table','watch_events'),
  ('0011','table','proactive_updates'),
  ('0011','table','watch_prefs'),
  ('0011','table','watch_cursors'),
  ('0014','table','matching_runs'),
  ('0014','table','matching_candidates'),
  ('0016','table','signals_models'),
  ('0016','table','signals_feeds'),
  ('0017','table','commission_ledger'),
  ('0018','table','position_checks'),
  ('0019','table','quote_indications'),
  ('0019','table','negotiation_rounds'),
  ('0021','table','calibration_bias'),
  ('0022','table','signals_predictions'),
  ('0022','table','flip_conditions'),
  ('0024','table','port_calls'),
  ('0025','table','estimate_revisions'),
  ('0025','function','estimate_revisions_immutable'),
  ('0025','function','estimate_revisions_parent_scope'),
  ('0027','table','desk_visibility'),
  ('0027','function','desk_sees_siblings')
)
select e.mig as migration, e.kind, e.name as missing_object
from expected e
where (e.kind = 'table'    and to_regclass('public.'||e.name) is null)
   or (e.kind = 'view'     and to_regclass('public.'||e.name) is null)
   or (e.kind = 'function' and not exists (
         select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
         where n.nspname='public' and p.proname=e.name))
order by e.mig, e.kind, e.name;

-- ---------------------------------------------------------------------------
-- Second check: the SECURITY properties, which a partial apply would also drop.
-- Again, empty result = correct.
-- ---------------------------------------------------------------------------
select 'view missing security_invoker' as problem, c.relname as object
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'v'
  and c.relname in ('open_tonnage_current','market_cell_lanes')
  and coalesce((select option_value from pg_options_to_table(c.reloptions)
                where option_name = 'security_invoker'), 'false') <> 'true'
union all
select 'RLS not enabled', c.relname
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
  and c.relname in ('tenants','desks','users','cp_clauses','outreach_log',
                    'commission_ledger','desk_visibility')
union all
select 'tenant DML not revoked (0026/0027/0028)', t.tbl
from (values ('tenants'),('cp_clauses'),('outreach_log'),('users'),
             ('desks'),('commission_ledger'),('desk_visibility'),
             -- 0028: the one where a tenant-writable table is a cross-tenant
             -- READ — `lib/ingest/store.ts` resolves message ownership from
             -- channel_accounts, so a pre-claimed row redirects a rival's mail.
             ('channel_accounts'),('ingested_events'),('connect_nonces')) as t(tbl)
-- to_regclass FIRST, and it must stay first. has_table_privilege RAISES on a
-- missing relation rather than returning false, so an un-applied 0029 aborted
-- this entire query and it reported nothing about ANY table — the file failed
-- precisely in the state it exists to detect. A missing table is reported by
-- the `expected` CTE above; this half only answers "and is it locked down".
where to_regclass('public.'||t.tbl) is not null
  and (has_table_privilege('authenticated', 'public.'||t.tbl, 'INSERT')
   or has_table_privilege('authenticated', 'public.'||t.tbl, 'UPDATE')
   or has_table_privilege('authenticated', 'public.'||t.tbl, 'DELETE'));
