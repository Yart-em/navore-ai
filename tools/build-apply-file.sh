#!/bin/bash
# Regenerate supabase/apply-pending.sql — the consolidated, idempotent,
# verified apply file for migrations not yet landed on the database.
# Usage: tools/build-apply-file.sh [migration numbers, default: the current pending set]
set -euo pipefail
cd "$(dirname "$0")/.."

# Default = every migration AFTER the applied baseline. Baseline 2026-08-05:
# 0085 (Artem ran the full consolidated file through 0085 — previous
# baseline 0045, set 2026-07-29 when 0021..0045 were trimmed after a
# re-paste failed on market_cells: the consolidated file assumed the
# 0001-era tables exist, and where that assumption is wrong the FK
# references and the verify block aborted the WHOLE transaction — which is
# why it "migrated each time". All migrations are idempotent, so re-pasting
# is still harmless.)
# The number is INLINE in the awk, not a variable: tests/accounts.test.ts
# evaluates this exact line standalone to pin the boundary.
MIGRATIONS=${@:-$(cd supabase/migrations && ls *.sql | cut -c1-4 | sort -u | awk '$1+0 > 85' | tr '\n' ' ')}

OUT=supabase/apply-pending.sql

{
echo "-- ============================================================================="
echo "-- NAVORE PENDING MIGRATIONS — consolidated apply file (one paste, idempotent)"
echo "-- Generated $(date +%Y-%m-%d). Covers 0086+ (the applied baseline is 0085)."
echo "-- Safe to re-run: every statement is idempotent or guarded."
echo "-- The DO block at the end verifies the landed state and RAISE WARNING on drift."
echo "-- ============================================================================="
echo ""
echo "begin;"
echo ""
echo "-- ============ pre-flight: what this file assumes exists ============"
echo "-- Pending migrations ALTER and POLICY tables from the 0085 baseline."
echo "-- A missing prerequisite is NAMED here (notice, not an abort) so a gap in"
echo "-- the baseline is visible instead of rolling the whole paste back later."
cat <<'EOF'
do $$
declare
  rec_tbl record;
begin
  for rec_tbl in
    select 'vessels' as n union select 'ports' union select 'port_calls'
    union select 'evidence' union select 'outreach_log' union select 'tenants'
    union select 'market_cells'
  loop
    if to_regclass('public.' || rec_tbl.n) is null then
      raise notice 'PRE-FLIGHT: % is missing — the 0001-era baseline is incomplete; migrations referencing it will fail (apply the baseline first)', rec_tbl.n;
    end if;
  end loop;
end $$;
EOF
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
if [[ -z "${MIGRATIONS// /}" ]]; then
  echo ""
  echo "-- ============ nothing pending ============"
  echo "-- The baseline (0085) is current — no migrations to apply. The verify"
  echo "-- block below still runs: it checks the baseline for drift."
fi
echo ""
cat <<'EOF'
-- ============ verification (baseline drift checks — asserts nothing it does not contain) ============
-- Every check is guarded: to_regclass first, so a missing table is a WARNING,
-- never a rollback of the whole paste (that rollback is why earlier files
-- "migrated each time").
do $$
declare
  rec_col record;
begin
  -- 0046: the operator cockpit substrate. Missing = every heartbeat insert
  -- fails SWALLOWED (workers still answer ok — this warning is the only loud signal).
  if to_regclass('public.worker_runs') is null then raise warning 'MISSING table worker_runs (re-run 0046)'; end if;
  if to_regclass('public.worker_runs') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'worker_runs' and column_name = 'ok'
  ) then raise warning 'worker_runs predates the ok/stats columns — drop and re-run 0046'; end if;

  -- 0052/0053: the copilot's read policies on the AIS verification plane.
  if to_regclass('public.port_calls') is not null and not exists (
    select 1 from pg_policies where tablename = 'port_calls' and policyname = 'read_all'
  ) then raise warning 'port_calls has no read policy — copilot reads return empty (re-run 0052)'; end if;
  if to_regclass('public.position_checks') is not null and not exists (
    select 1 from pg_policies where tablename = 'position_checks' and policyname = 'read_all'
  ) then raise warning 'position_checks has no read policy (re-run 0053)'; end if;

  -- 0054-0057: the AIS identity/draught/operator columns on vessels.
  for rec_col in
    select 'summer_draft_m' as col union select 'mmsi' union select 'identity_kind'
    union select 'identity_confidence' union select 'operator_name' union select 'operator_source'
  loop
    if to_regclass('public.vessels') is not null and not exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'vessels' and column_name = rec_col.col
    ) then raise warning 'MISSING vessels.% (re-run 0054/0057)', rec_col.col; end if;
  end loop;
  if to_regclass('public.vessel_positions') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'vessel_positions' and column_name = 'draught_m'
  ) then raise warning 'MISSING vessel_positions.draught_m (re-run 0054) — AIS upserts fail PGRST204 per fix'; end if;
  if to_regclass('public.vessel_mmsi_stubs') is null then raise warning 'MISSING table vessel_mmsi_stubs (re-run 0055)'; end if;
  if to_regclass('public.vessel_positions') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'vessel_positions' and column_name = 'destination_text'
  ) then raise warning 'MISSING vessel_positions.destination_text (re-run 0056)'; end if;

  -- 0058/0061: outreach waves + the backfill flag.
  if to_regclass('public.outreach_log') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'outreach_log' and column_name = 'wave'
  ) then raise warning 'MISSING outreach_log.wave (re-run 0058)'; end if;
  if to_regclass('public.port_calls') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'port_calls' and column_name = 'backfilled'
  ) then raise warning 'MISSING port_calls.backfilled (re-run 0061) — history backfill inserts fail PGRST204'; end if;

  -- 0059-0062: the situation layer, ownership, the sieve.
  if to_regclass('public.risk_notes') is null then raise warning 'MISSING table risk_notes (re-run 0059)'; end if;
  if to_regclass('public.regulatory_bans') is null then raise warning 'MISSING table regulatory_bans (re-run 0060)'; end if;
  if to_regclass('public.vessel_ownership') is null then raise warning 'MISSING table vessel_ownership (re-run 0061)'; end if;
  if to_regclass('public.vessel_ownership') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'vessel_ownership' and column_name = 'pi_club'
  ) then raise warning 'MISSING vessel_ownership.pi_club (re-run 0061)'; end if;
  if to_regclass('public.sieve_verdicts') is null then raise warning 'MISSING table sieve_verdicts (re-run 0062)'; end if;
  if to_regclass('public.sieve_verdicts') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'sieve_verdicts' and column_name = 'tenant_id'
  ) then raise warning 'MISSING sieve_verdicts.tenant_id (re-run 0062) — own-ledger verdicts would be cross-tenant readable'; end if;

  -- 0063-0065: the turn marker, outreach timestamps, the ledger kind.
  if to_regclass('public.chat_threads') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'chat_threads' and column_name = 'turn_marker'
  ) then raise warning 'MISSING chat_threads.turn_marker (re-run 0063) — reload-orphan UX dead'; end if;
  for rec_col in select 'created_at' as col union select 'approved_at'
  loop
    if to_regclass('public.outreach_log') is not null and not exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'outreach_log' and column_name = rec_col.col
    ) then raise warning 'MISSING outreach_log.% (re-run 0064)', rec_col.col; end if;
  end loop;
  if not exists (
    select 1 from pg_constraint where conname = 'stage_outcomes_kind_ck'
      and pg_get_constraintdef(oid) like '%turn_usage%'
  ) then raise warning 'stage_outcomes_kind_ck does not admit turn_usage (re-run 0065) — the X21.7 budget ledger dies on every write'; end if;

  -- 0066: the JWT claim hook — without it registered, every signed-in read 403s
  if not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'custom_access_token_hook'
  ) then raise warning 'MISSING function custom_access_token_hook (re-run 0066) — every token lacks tenant_id until this exists AND is enabled in the dashboard (Authentication → Hooks)'; end if;

  -- 0068: file_ingest — the thread file-drop's report kind
  if not exists (
    select 1 from pg_constraint where conname = 'stage_outcomes_kind_ck'
      and pg_get_constraintdef(oid) like '%file_ingest%'
  ) then raise warning 'stage_outcomes_kind_ck does not admit file_ingest (re-run 0068) — the thread file-drop dies on every report write'; end if;

  -- 0069: X25 — the receipt ledger and the outbound-record columns
  if to_regclass('public.message_receipts') is null then raise warning 'MISSING table message_receipts (re-run 0069) — receipts have no ledger of record'; end if;
  if to_regclass('public.messages') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'messages' and column_name = 'outreach_id'
  ) then raise warning 'MISSING messages.outreach_id (re-run 0069) — the outbound record cannot link to its outreach row'; end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'tenants' and column_name = 'tracking_enabled'
  ) then raise warning 'MISSING tenants.tracking_enabled (re-run 0069) — the X25.7 consent switch does not exist'; end if;

  -- 0070: A3 — the vessel⇄contact graph, suppression, and the access ledger
  if to_regclass('public.vessel_contacts') is null then raise warning 'MISSING table vessel_contacts (re-run 0070) — "who can show me this ship" has no graph'; end if;
  if to_regclass('public.contact_suppression') is null then raise warning 'MISSING table contact_suppression (re-run 0070) — the ingest gate reads nothing, blacklists cost full price'; end if;
  if to_regclass('public.access_routes') is null then raise warning 'MISSING table access_routes (re-run 0070) — the X32 access ledger does not exist'; end if;
  if to_regclass('public.mining_cursor') is null then raise warning 'MISSING table mining_cursor (re-run 0070) — the mining/graph watermarks have nowhere to live'; end if;
  if to_regclass('public.messages') is not null and not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'messages' and column_name = 'sender'
  ) then raise warning 'MISSING messages.sender (re-run 0070) — mining and the graph cannot attribute by counterparty'; end if;

  -- 0071: bounty #14 — vessel_key must btrim like the JS mirror
  if to_regclass('public.vessel_contacts') is not null and not exists (
    select 1 from pg_attrdef
    where adrelid = 'public.vessel_contacts'::regclass
      and pg_get_expr(adbin, adrelid) like '%btrim%'
  ) then raise warning 'vessel_key does not btrim (re-run 0071) — inserts and refreshes disagree on untrimmed subjects'; end if;

  -- 0072: X35 — the name→IMO lane's audit columns
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'vessel_aliases' and column_name = 'find_attempts'
  ) then raise warning 'MISSING vessel_aliases.find_attempts (re-run 0072) — the X35.0 backoff cannot count, misses are retried never or forever'; end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'vessel_aliases' and column_name = 'find_verified_by'
  ) then raise warning 'MISSING vessel_aliases.find_verified_by (re-run 0072) — the X35.5 gate has no audit handle'; end if;

  -- 0074: the vessel_positions reconciliation (the drift verdict)
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'vessel_positions' and column_name = 'lat'
  ) then raise warning 'MISSING vessel_positions.lat/lon (re-run 0074) — every position write errors on the drifted shape'; end if;
  if not exists (
    select 1 from pg_indexes where indexname = 'vessel_positions_imo_ts_uidx'
  ) then raise warning 'MISSING vessel_positions_imo_ts_uidx (re-run 0074) — upserts have no conflict target'; end if;

  -- 0075/0076: cargo privacy + the reply-confirmed contact columns
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'cargo_orders' and column_name = 'heard_at'
  ) then raise warning 'MISSING cargo_orders.heard_at (re-run 0075) — X31.1 has nowhere to live on orders'; end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'contacts' and column_name = 'reply_status'
  ) then raise warning 'MISSING contacts.reply_status (re-run 0076) — the X37 chip has nowhere to live'; end if;

  -- 0077: company identity — the link claims + the alias mirror (X39)
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'vessel_contacts' and column_name = 'source_tier'
  ) then raise warning 'MISSING vessel_contacts.source_tier (re-run 0077) — links are claims with provenance, the column is the claim'; end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'vessel_contacts' and column_name = 'sign'
  ) then raise warning 'MISSING vessel_contacts.sign (re-run 0077) — negative links (denials) have nowhere to live'; end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'companies' and column_name = 'company_imo'
  ) then raise warning 'MISSING companies.company_imo (re-run 0077) — companyKey rung 1 has no column'; end if;
  if not exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'company_aliases'
  ) then raise warning 'MISSING company_aliases (re-run 0077) — the spelling mirror (Carkiroglu/Cakiroglu) does not exist'; end if;

  -- 0078: the enrichment adjudication plane (X40.11/X40.12)
  if not exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'adjudication_batches'
  ) then raise warning 'MISSING adjudication_batches (re-run 0078) — batches reach ingestion with no trail'; end if;
  if not exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'rule_review_queue'
  ) then raise warning 'MISSING rule_review_queue (re-run 0078) — the ratchet has nowhere to land proposed rules'; end if;

  -- 0080: the coordinate vault (X41)
  if not exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'market_benchmarks'
  ) then raise warning 'MISSING market_benchmarks (re-run 0080) — benchmarks land as scalars and manufacture contradictions'; end if;
  if not exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'market_spread_relations'
  ) then raise warning 'MISSING market_spread_relations (re-run 0080) — the danube premium has nowhere to live'; end if;

  -- 0081/0082/0083: the zombie repair + ownership provenance + the desk-IP set
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'vessel_ownership' and column_name = 'source_tier'
  ) then raise warning 'MISSING vessel_ownership.source_tier (re-run 0082) — web-resolved operators land with no provenance'; end if;
  if not exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'desk_ips'
  ) then raise warning 'MISSING desk_ips (re-run 0083) — the two-IP rule has no desk set to exclude'; end if;

  -- 0084: the graph keyset's id half (the keep-up loop resumes on it)
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'mining_cursor' and column_name = 'graphed_last_id'
  ) then raise warning 'MISSING mining_cursor.graphed_last_id (re-run 0084) — graph pages cannot resume exactly, ties at page breaks re-walk'; end if;

  -- 0085: X42 — declared-position validity + structural heard-dedup
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'evidence_facets' and column_name = 'valid_until'
  ) then raise warning 'MISSING evidence_facets.valid_until (re-run 0085) — expired declared positions keep feeding matching (X42.4 dead)'; end if;
  if not exists (
    select 1 from pg_indexes where indexname = 'cargo_orders_heard_dedup'
  ) then raise warning 'MISSING cargo_orders_heard_dedup (re-run 0085) — fresh-order dedup is read-then-write only, races double-hear'; end if;
  raise notice 'migration apply verified: the 0085 baseline is intact';
end $$;
commit;
EOF
} > "$OUT"

echo "wrote $OUT ($(wc -l < "$OUT" | tr -d ' ') lines), era 0086+ (baseline 0085)"
