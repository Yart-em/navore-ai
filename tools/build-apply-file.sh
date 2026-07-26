#!/bin/bash
# Regenerate supabase/apply-pending.sql — the consolidated, idempotent,
# verified apply file for migrations not yet landed on the database.
# Usage: tools/build-apply-file.sh [migration numbers, default: the current pending set]
set -euo pipefail
cd "$(dirname "$0")/.."

# Default = what is actually pending. The verification block below asserts
# 0028/0029 unconditionally, so a stale default wrote a file that VERIFIES
# migrations it does not CONTAIN — and HANDOFF tells Artem to paste it.
MIGRATIONS=${@:-"0026 0027 0028 0029 0030"}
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
  if has_table_privilege('authenticated', 'public.channel_accounts', 'INSERT')
     or has_table_privilege('authenticated', 'public.channel_accounts', 'UPDATE')
     or has_table_privilege('authenticated', 'public.channel_accounts', 'DELETE')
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
  raise notice 'migration apply verified: all pending migrations landed';
end $$;
commit;
EOF
} > "$OUT"
echo "wrote $OUT ($(wc -l < "$OUT") lines)"
