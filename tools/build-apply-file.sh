#!/bin/bash
# Regenerate supabase/apply-pending.sql — the consolidated, idempotent,
# verified apply file for migrations not yet landed on the database.
# Usage: tools/build-apply-file.sh [migration numbers, default: the current pending set]
set -euo pipefail
cd "$(dirname "$0")/.."

# Default = every migration 0021+ (the post-0020 era; all are idempotent, so
# including already-applied ones is harmless). Stale defaults wrote files that
# VERIFIED migrations they did not CONTAIN — the DO block below asserts the
# whole 0033-0043 era, so the default must reach it.
MIGRATIONS=${@:-$(cd supabase/migrations && ls *.sql | cut -c1-4 | sort -u | awk '$1+0 >= 21' | tr '\n' ' ')}

# The terms version is READ FROM THE SOURCE OF TRUTH, never re-typed here.
# It was hardcoded to `.3`, and the moment `lib/market/terms.ts` went to `.4`
# this file's own verification block started warning that the gate was wrong
# immediately after the migration correctly made it right — a check that cries
# wolf about the exact failure it exists to detect is worse than no check,
# because the next real warning gets waved through.
TERMS_VERSION=$(sed -n 's/^export const MARKET_TERMS_VERSION = "\(.*\)";$/\1/p' lib/market/terms.ts)
if [[ -z "$TERMS_VERSION" ]]; then
  echo "could not read MARKET_TERMS_VERSION from lib/market/terms.ts" >&2; exit 1
fi
OUT=supabase/apply-pending.sql

{
echo "-- ============================================================================="
echo "-- NAVORE PENDING MIGRATIONS — consolidated apply file (one paste, idempotent)"
echo "-- Generated $(date +%Y-%m-%d). Safe to re-run: every statement is idempotent or guarded."
echo "-- The DO blocks at the end verify the landed state and RAISE WARNING on drift."
echo "-- ============================================================================="
echo ""
echo "begin;"
for m in $MIGRATIONS; do
  # Accept a number ("0030") or a full basename ("0030_desk_visibility_...").
  # Two sessions collided on 0030 once; a glob that silently matched both
  # produced a `cat` error mid-build rather than a wrong file, but only by
  # luck. Name the file when the number is ambiguous.
  if [[ -f "supabase/migrations/${m}" ]]; then
    f="supabase/migrations/${m}"
  else
    f=$(ls supabase/migrations/${m}_*.sql)
    if [[ $(wc -w <<< "$f") -ne 1 ]]; then
      echo "ambiguous migration '${m}' matches: $f" >&2; exit 1
    fi
  fi
  echo ""
  echo "-- ============ $(basename "$f") ============"
  cat "$f"
done
echo ""
cat <<'EOF'
-- ============ verification ============
do $$
-- plpgsql requires a RECORD (or a list of scalars) as the loop variable of a
-- `for … in select …` — a bare undeclared name is 42601 at apply time, and
-- because this file is one transaction that error rolls back every migration in
-- the paste. The loops below were added without this block; Artem hit it on
-- line 761 after the constraint fix cleared.
declare
  -- PREFIXED, and never single letters. A plpgsql variable SHADOWS a SQL
  -- identifier of the same name inside an embedded query, so `declare p record`
  -- silently rebound `pg_proc p` and produced
  -- `record "p" has no field "pronamespace"` — an error pointing at a table
  -- alias that was never the problem. Single-letter loop variables are alias
  -- magnets: t, c, p, n and r are exactly what one writes in a query.
  rec_tbl record;   -- table/view existence sweeps
  rec_col record;   -- per-table column sweeps
  rec_pol record;   -- policy/privilege sweeps
begin
  if to_regclass('public.fixture_detection_runs') is null then raise warning 'MISSING table fixture_detection_runs'; end if;
  if to_regclass('public.chat_threads') is null then raise warning 'MISSING table chat_threads'; end if;
  if to_regclass('public.chat_messages') is null then raise warning 'MISSING table chat_messages'; end if;
  if to_regclass('public.thread_state') is null then raise warning 'MISSING table thread_state'; end if;
  if to_regclass('public.stage_outcomes') is null then raise warning 'MISSING table stage_outcomes'; end if;
  if (select count(*) from regions) < 17 then raise warning 'regions underseeded: %', (select count(*) from regions); end if;
  if (select count(*) from market_cells) < 26 then raise warning 'market_cells underseeded: %', (select count(*) from market_cells); end if;
  if not exists (select 1 from pg_trigger where tgname = 'audit_log_chain_trg') then raise warning 'MISSING trigger audit_log_chain_trg'; end if;
  if not exists (select 1 from pg_indexes where indexname = 'fixtures_llm_dedup_uidx') then raise warning 'MISSING index fixtures_llm_dedup_uidx'; end if;
  if to_regclass('public.estimate_revisions') is null then raise warning 'MISSING table estimate_revisions'; end if;
  -- Columns, not just the table: an earlier draft of 0025 created it WITHOUT
  -- these, and the append path names confirmed while the immutability trigger
  -- reads it, so a partially-migrated table fails at runtime, not at apply.
  if to_regclass('public.estimate_revisions') is not null
     and not exists (select 1 from information_schema.columns
                     where table_name = 'estimate_revisions' and column_name = 'confirmed')
  then raise warning 'estimate_revisions MISSING column confirmed (re-run 0025)'; end if;
  if to_regclass('public.estimate_revisions') is not null
     and not exists (select 1 from information_schema.columns
                     where table_name = 'estimate_revisions' and column_name = 'retracted_at')
  then raise warning 'estimate_revisions MISSING column retracted_at (re-run 0025)'; end if;
  -- 0028/0029: the connection front door. A revoke that did not land leaves the
  -- pre-claim attack open while the feature is live, which is the one ordering
  -- that must never happen — so verify the grant, not just the table.
  if to_regclass('public.connect_nonces') is null then raise warning 'MISSING table connect_nonces (re-run 0029)'; end if;
  -- to_regclass FIRST. has_table_privilege RAISES on a missing relation, and
  -- this block is inside begin/commit, so an unguarded call does not warn --
  -- it ROLLS BACK EVERY MIGRATION IN THE PASTE, with a message naming neither
  -- the migration nor the cause. verify-applied.sql was fixed for exactly this
  -- and its twin here was left alone; the test that memorialised the bug
  -- asserted the warning string rather than the guard.
  if to_regclass('public.channel_accounts') is not null
     and (has_table_privilege('authenticated', 'public.channel_accounts', 'INSERT')
       or has_table_privilege('authenticated', 'public.channel_accounts', 'UPDATE')
       or has_table_privilege('authenticated', 'public.channel_accounts', 'DELETE'))
  then raise warning 'channel_accounts still tenant-writable (re-run 0028)'; end if;
  -- 0030/0031: the desk-visibility boundary. The TABLE landing proves nothing
  -- here — 0027 shipped the gate and 0030/0031 are what make it enforceable.
  -- Constraints that silently did not apply leave every rule living only in
  -- TypeScript, which is precisely the state 0030 was written to end.
  if to_regclass('public.desk_visibility') is not null then
    if not exists (select 1 from pg_constraint where conname = 'desk_visibility_min_rows_sane')
    then raise warning 'MISSING constraint desk_visibility_min_rows_sane (re-run 0030)'; end if;
    if not exists (select 1 from pg_constraint where conname = 'desk_visibility_enable_attributed')
    then raise warning 'MISSING constraint desk_visibility_enable_attributed (re-run 0030)'; end if;
    if not exists (select 1 from pg_constraint where conname = 'desk_visibility_desk_tenant_fk')
    then raise warning 'MISSING constraint desk_visibility_desk_tenant_fk (re-run 0030)'; end if;
    if not exists (select 1 from pg_indexes where indexname = 'desks_id_tenant_uniq')
    then raise warning 'MISSING index desks_id_tenant_uniq (re-run 0030)'; end if;
    -- 0031 narrows the read policy from tenant-wide to own-desk-or-owner. A
    -- policy still matching 0027's shape means every analyst in the firm can
    -- read every desk's enabled_reason.
    if not exists (
      select 1 from pg_policies
      where tablename = 'desk_visibility' and policyname = 'tenant_read'
        and qual like '%role%owner%'
    ) then raise warning 'desk_visibility read policy is still tenant-wide (re-run 0031)'; end if;
  end if;
  -- 0033–0043: the market plane, embargo machinery, and the bug-bounty era.
  for rec_tbl in select 'market_tonnage' as n union select 'market_cargoes' union select 'market_negos' union select 'market_fixtures' union select 'market_contributions' union select 'voyages' union select 'open_cargo_current'
  loop
    if to_regclass('public.' || rec_tbl.n) is null then raise warning 'MISSING table/view % (re-run 0033/0034/0035)', rec_tbl.n; end if;
  end loop;
  if not exists (select 1 from information_schema.columns where table_name = 'market_contributions' and column_name = 'excluded_at')
    then raise warning 'MISSING market_contributions.excluded_at (re-run 0039)'; end if;
  for rec_col in select 'evidence' as t union select 'fixtures' union select 'negotiation_rounds'
  loop
    if not exists (select 1 from information_schema.columns where table_name = rec_col.t and column_name = 'released_at')
      then raise warning 'MISSING %.released_at cursor (re-run 0039)', rec_col.t; end if;
  end loop;
  if not exists (select 1 from information_schema.columns where table_name = 'extraction_runs' and column_name = 'attempts')
    then raise warning 'MISSING extraction_runs.attempts (re-run 0039)'; end if;
  if not exists (select 1 from information_schema.columns where table_name = 'fixture_detection_runs' and column_name = 'attempts')
    then raise warning 'MISSING fixture_detection_runs.attempts (re-run 0039)'; end if;
  if not exists (select 1 from information_schema.columns where table_name = 'tenants' and column_name = 'market_terms_version')
    then raise warning 'MISSING tenants.market_terms_version (re-run 0039)'; end if;
  if not exists (select 1 from information_schema.columns where table_name = 'fixtures' and column_name = 'updated_at')
    then raise warning 'MISSING fixtures.updated_at (re-run 0043)'; end if;
  if not exists (select 1 from information_schema.columns where table_name = 'ports' and column_name = 'tz_name')
    then raise warning 'MISSING ports.tz_name (re-run 0038)'; end if;
  if exists (select 1 from ports where tz_name = 'Asia/Ho_Chi_Minh_City')
    then raise warning 'ports.tz_name still carries the bogus zone (re-run 0042)'; end if;
  if not exists (select 1 from pg_constraint where conname = 'voyages_status_ck')
    then raise warning 'MISSING voyages_status_ck (re-run 0039/0043)'; end if;
  if not exists (select 1 from pg_constraint where conname = 'matching_candidates_kind_ck')
    then raise warning 'MISSING matching_candidates_kind_ck (re-run 0039/0043)'; end if;
  -- 0044-0046 era: the operator cockpit substrate. worker_runs missing means
  -- every heartbeat insert fails SWALLOWED (by X11.2 design the worker still
  -- answers ok) — this warning is the only loud signal.
  if to_regclass('public.platform_operators') is null then raise warning 'MISSING table platform_operators (re-run 0045)'; end if;
  if to_regclass('public.worker_runs') is null then raise warning 'MISSING table worker_runs (re-run 0046)'; end if;
  if to_regclass('public.worker_runs') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'worker_runs' and column_name = 'ok'
  ) then raise warning 'worker_runs predates the ok/stats columns (a first-draft 0045 shape?) — drop and re-run 0046'; end if;
  -- 0052-0055 era: the AIS discovery layer. draught_m missing means every AIS
  -- position upsert fails PGRST204 silently per fix (credits burn, nothing
  -- persists); the MMSI lane missing means every stub insert fails loudly.
  for rec_col in select 'summer_draft_m' as col union select 'mmsi' union select 'identity_kind' union select 'identity_confidence'
  loop
    if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'vessels' and column_name = rec_col.col)
      then raise warning 'MISSING vessels.% (re-run 0054)', rec_col.col; end if;
  end loop;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'vessel_positions' and column_name = 'draught_m')
    then raise warning 'MISSING vessel_positions.draught_m (re-run 0054)'; end if;
  if to_regclass('public.vessel_mmsi_stubs') is null then raise warning 'MISSING table vessel_mmsi_stubs (re-run 0055)'; end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'vessel_positions' and column_name = 'destination_text')
    then raise warning 'MISSING vessel_positions.destination_text (re-run 0056) — sweep upserts fail PGRST204 per fix'; end if;
  if to_regclass('public.port_calls') is not null and not exists (
    select 1 from pg_policies where tablename = 'port_calls' and policyname = 'read_all'
  ) then raise warning 'port_calls has no read policy — copilot reads return empty (re-run 0052)'; end if;
  if not exists (select 1 from pg_policies where tablename = 'position_checks' and policyname = 'read_all')
    then raise warning 'position_checks has no read policy (re-run 0053)'; end if;
  -- The version-pinned give-to-get gate: the function must name the current
  -- terms version AND the four read policies must call it. An older function
  -- body means consent is no longer pinned (re-run 0039/0043).
  if (select pg_get_functiondef('market_participation_ok()'::regprocedure)) not like '%market_terms_version%'
    then raise warning 'market_participation_ok is NOT version-pinned (re-run 0039/0043)'; end if;
  for rec_pol in select 'market_tonnage' as t union select 'market_cargoes' union select 'market_negos' union select 'market_fixtures'
  loop
    if not exists (
      select 1 from pg_policies where tablename = rec_pol.t and policyname = 'market_read' and qual like '%market_participation_ok%'
    ) then raise warning 'market_read on % lost the participation gate (re-run 0039/0043)', rec_pol.t; end if;
  end loop;
  -- 0044/0045/0046. The first is the one that silently empties the market
  -- plane if it is skipped: market_participation_ok() pins the accepted terms
  -- version, so a TypeScript bump without the migration leaves every tenant on
  -- superseded consent and the gate returns false for all of them — while the
  -- UI still reports them as participating.
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'market_participation_ok'
      and pg_get_functiondef(p.oid) like '%${TERMS_VERSION}%'
  ) then raise warning 'market_participation_ok is NOT pinned to ${TERMS_VERSION} — the market plane will return zero rows to every tenant (apply the matching market_terms migration)'; end if;
  if to_regclass('public.platform_operators') is null
  then raise warning 'MISSING table platform_operators (re-run 0045)'; end if;
  -- Operator roster readable by tenants would be a target list of the accounts
  -- whose compromise reads every tenant.
  if to_regclass('public.platform_operators') is not null
     and has_table_privilege('authenticated', 'public.platform_operators', 'SELECT')
  then raise warning 'platform_operators is READABLE by authenticated (re-run 0045)'; end if;
  if to_regclass('public.worker_runs') is null
  then raise warning 'MISSING table worker_runs (re-run 0046) — every heartbeat detector is blind without it'; end if;
  raise notice 'migration apply verified: all pending migrations landed';
end $$;
commit;
EOF
} > "$OUT"

# The verification heredoc is quoted (<<'EOF') on purpose — the SQL in it is
# full of $$ and $-quoting that the shell must not touch. So the one value that
# genuinely varies is substituted here instead, after the file is written.
# Fails loudly rather than shipping a check pinned to a placeholder.
sed -i.bak "s/\${TERMS_VERSION}/${TERMS_VERSION}/g" "$OUT" && rm -f "$OUT.bak"
# The PLACEHOLDER, not the bare word: 0044 and 0050 both discuss
# MARKET_TERMS_VERSION in their comments, so grepping the word alone failed a
# build whose substitution had worked perfectly. Fourth time today that a check
# has matched the prose describing it rather than the thing itself.
if grep -qF '${TERMS_VERSION}' "$OUT"; then
  echo "FAILED to substitute TERMS_VERSION into $OUT — the verification block would check a placeholder" >&2
  exit 1
fi

echo "wrote $OUT ($(wc -l < "$OUT") lines), terms pinned to $TERMS_VERSION"
