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
                    'commission_ledger','desk_visibility',
                    -- channel_accounts KEEPS its SELECT grant by design (0028),
                    -- so RLS is the only thing scoping it. Disabled, every desk
                    -- reads every other desk's provider_account_id — the
                    -- reconnaissance half of the attack 0028 exists to stop.
                    'channel_accounts','ingested_events','connect_nonces')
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
-- `case`, not a bare `and`: SQL specifies no WHERE-clause evaluation order, so
-- relying on to_regclass sorting first is a planner cost heuristic, not a
-- guarantee. A cheaper rewrite of the OR flips it back to the aborting form.
where case
        when to_regclass('public.'||t.tbl) is null then false
        else has_table_privilege('authenticated', 'public.'||t.tbl, 'INSERT')
          or has_table_privilege('authenticated', 'public.'||t.tbl, 'UPDATE')
          or has_table_privilege('authenticated', 'public.'||t.tbl, 'DELETE')
          -- anon was never checked, and both migrations revoke from it too.
          or has_table_privilege('anon', 'public.'||t.tbl, 'INSERT')
          or has_table_privilege('anon', 'public.'||t.tbl, 'UPDATE')
          or has_table_privilege('anon', 'public.'||t.tbl, 'DELETE')
      end
union all
-- SELECT is the privilege 0029's revoke exists to protect ("cannot quietly hand
-- a tenant read access to another desk's live nonce"), and nothing checked it.
select 'service-role-only table is readable by a tenant', t.tbl
from (values ('connect_nonces'),('ingested_events')) as t(tbl)
where case
        when to_regclass('public.'||t.tbl) is null then false
        else has_table_privilege('authenticated', 'public.'||t.tbl, 'SELECT')
          or has_table_privilege('anon', 'public.'||t.tbl, 'SELECT')
      end
union all
-- 0028's policy SHAPE. Grants intact + policy replaced with `using (true)` is a
-- cross-tenant read that every check above reports clean.
select 'channel_accounts policy is not select-only tenant-scoped', coalesce(p.polname::text, '(none)')
from (select 1) x
left join pg_policy p on p.polrelid = to_regclass('public.channel_accounts')
where to_regclass('public.channel_accounts') is not null
  and (p.polname is null
       or p.polcmd <> 'r'
       or pg_get_expr(p.polqual, p.polrelid) not like '%current_tenant_id()%');

-- ---------------------------------------------------------------------------
-- Third check: PARTITIONS.
--
-- This check exists because of a bug in this file. The `expected` list above
-- was generated by parsing `create table (\w+)` out of the migrations, and
-- 0001 creates its partitions inside a DO block via
-- `format('create table if not exists %I partition of %I ...')`. The parser
-- captured the literal word `if` as a table name — so this file reported a
-- missing table called "if" against a database where nothing was missing, and
-- reported NOTHING about the partitions themselves.
--
-- That is the worse half. `messages`, `evidence`, `audit_log` and
-- `vessel_positions` are partitioned; if the DO block never ran, the parent
-- tables exist and the `expected` check passes, and every INSERT fails at
-- RUNTIME with "no partition of relation ... found for row". A verifier that
-- returns clean on that is worse than no verifier.
--
-- 0001 creates 14 monthly partitions (2026-07 .. 2027-08) plus a default per
-- table, so 15 is the floor.
-- ---------------------------------------------------------------------------
select 'partitions missing (0001 DO block did not run)' as problem,
       parent.relname as object,
       count(child.oid) as have,
       15 as expected_at_least
from pg_class parent
join pg_namespace n on n.oid = parent.relnamespace
left join pg_inherits i on i.inhparent = parent.oid
left join pg_class child on child.oid = i.inhrelid
where n.nspname = 'public'
  and parent.relname in ('messages','evidence','audit_log','vessel_positions')
  and parent.relkind = 'p'
group by parent.relname
having count(child.oid) < 15;

-- ---------------------------------------------------------------------------
-- Fourth check: the partition RUNWAY.
--
-- 0001's series stops at 2027-08-01. Past that every row lands in the DEFAULT
-- partition. Nothing breaks that day — which is the problem, because it fails
-- SILENTLY — but once rows sit in the default partition you cannot ATTACH a
-- new partition covering their range without moving them out first, and on
-- `messages` that is a maintenance window nobody planned.
--
-- Returns a row when under 90 days of runway remain. Empty = fine.
-- ---------------------------------------------------------------------------
select 'partition runway running out' as problem,
       parent.relname as object,
       max(substring(child.relname from '\d{4}_\d{2}$')) as last_month
from pg_class parent
join pg_namespace n on n.oid = parent.relnamespace
join pg_inherits i on i.inhparent = parent.oid
join pg_class child on child.oid = i.inhrelid
where n.nspname = 'public'
  and parent.relname in ('messages','evidence','audit_log','vessel_positions')
  and child.relname ~ '\d{4}_\d{2}$'
group by parent.relname
having to_date(max(substring(child.relname from '\d{4}_\d{2}$')), 'YYYY_MM')
       < (current_date + interval '90 days');

-- ---------------------------------------------------------------------------
-- Fifth check: COLUMNS, for the one case where `create table if not exists`
-- silently does nothing.
--
-- 0001 creates `vessel_positions` (partitioned; imo, ts, geo, speed,
-- destination). 0018 then says `create table if not exists vessel_positions`
-- with a DIFFERENT shape — lat, lon, speed_kn, course_deg, status,
-- observed_at, source. Because the table already exists, that statement is a
-- NO-OP and 0018's columns never land. Nothing errors at apply time; the
-- failure surfaces as 42703 "column does not exist" the first time
-- `lib/ais/worker.ts` writes a fix.
--
-- Every existence check in this file passes on that state, which is why it
-- needs a column check. Flagged to the AIS owner; this makes it visible
-- instead of a line in HANDOFF.md.
-- ---------------------------------------------------------------------------
select '0018 no-op: vessel_positions missing its AIS columns' as problem,
       c.col as object
from (values ('lat'),('lon'),('speed_kn'),('course_deg'),
             ('status'),('observed_at'),('source')) as c(col)
where to_regclass('public.vessel_positions') is not null
  and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'vessel_positions'
      and column_name = c.col);

-- ---------------------------------------------------------------------------
-- Sixth check: 0039–0046, the X11 / market-terms batch.
--
-- The first one below is the reason this section exists. `market_participation_ok()`
-- pins the ACCEPTED TERMS VERSION. Bumping `MARKET_TERMS_VERSION` in TypeScript
-- without applying 0044 leaves every tenant holding superseded consent, so the
-- gate returns false for all of them and the market plane returns ZERO ROWS —
-- while the consent screen still reports the firm as participating. A silent
-- empty market is indistinguishable from a quiet one, which is exactly the
-- failure `lib/read-auth.ts` and 0036 were both written to prevent.
-- ---------------------------------------------------------------------------
select 'market_participation_ok not pinned to the current terms version — market plane returns zero rows to everyone' as problem,
       'market-terms-2026-07-27.3' as expected_version
where not exists (
  select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname = 'market_participation_ok'
    and pg_get_functiondef(p.oid) like '%market-terms-2026-07-27.3%'
);

select 'missing object' as problem, t.name as object, t.mig as migration
from (values
  ('platform_operators', '0045'),   -- X11.1 operator allowlist
  ('worker_runs',        '0046')    -- X11.2 heartbeats; every heartbeat detector is blind without it
) as t(name, mig)
where to_regclass('public.' || t.name) is null;

-- The operator roster must not be readable by a tenant JWT: it is a list of the
-- accounts whose compromise reads every tenant on the platform.
select 'platform_operators is reachable by a tenant JWT' as problem, priv as object
from (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) as p(priv)
where to_regclass('public.platform_operators') is not null
  and has_table_privilege('authenticated', 'public.platform_operators', p.priv);

-- ---------------------------------------------------------------------------
-- X52.3 (0120): the three SECURITY DEFINER functions the 2026-08-23 advisors
-- flagged must not be executable by anon/authenticated — has_function_privilege
-- reports the EFFECTIVE privilege, so the PUBLIC grant they would otherwise
-- inherit is covered by the same check.
-- ---------------------------------------------------------------------------
select 'X52.3: definer function still executable by anon/authenticated (re-run 0120)' as problem,
       n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as object
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('audit_log_chain', 'map_outbound_release_stuck', 'rls_auto_enable')
  and (has_function_privilege('anon', p.oid, 'EXECUTE')
       or has_function_privilege('authenticated', p.oid, 'EXECUTE'));
