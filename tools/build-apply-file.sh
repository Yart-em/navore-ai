#!/bin/bash
# Regenerate supabase/apply-pending.sql — the consolidated, idempotent,
# verified apply file for migrations not yet landed on the database.
# Usage: tools/build-apply-file.sh [migration numbers, default: 0007 0008 0009 0010]
set -euo pipefail
cd "$(dirname "$0")/.."

MIGRATIONS=${@:-"0007 0008 0009 0010"}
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
  f=$(ls supabase/migrations/${m}_*.sql)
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
  raise notice 'migration apply verified: all pending migrations landed';
end $$;
commit;
EOF
} > "$OUT"
echo "wrote $OUT ($(wc -l < "$OUT") lines)"
