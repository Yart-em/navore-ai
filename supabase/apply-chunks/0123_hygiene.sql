-- 0123 — X52.8: index and RLS hygiene, from the 2026-08-23 advisor parse
-- (414 performance + 128 security lints). One cleanup migration; every
-- decision recorded here in the header, because the next audit reads this
-- file, not the advisor output.
--
-- ── 1. UNINDEXED FOREIGN KEYS (202 lints): the hot handful indexed, the rest
--    DECLINED BY CLASS. ──
-- Indexed below: the FK columns on hot read paths — cargo_orders.load_port /
-- disch_port (every lane and board read), outreach_log.counterparty_id /
-- cargo_order_id / imo / contact_id (the /comms strips, the order funnel, the
-- vessel lane), matching_candidates.imo (the per-hull candidate read),
-- chat_messages.tenant_id (the RLS predicate on every transcript read). All
-- `create index if not exists`; the nullable FKs take the house partial form
-- (`where … is not null`, 0032/0069's pattern).
--
-- DECLINED BY CLASS, stated once: the rest of the 202 are PARTITION-MULTIPLIED
-- NOISE. messages, evidence, audit_log, chat_messages and vessel_positions are
-- monthly-partitioned; the advisor counts one parent FK once per child, and
-- partitioned children inherit the parent's access pattern — reads reach a
-- partition through the parent's tenant-/time-ordered indexes, so a per-child
-- FK index buys nothing the parent indexes do not already serve and costs
-- write amplification on the hottest append paths in the system. Not indexed,
-- here, as a class.
--
-- Also declined, individually: outreach_log.approved_by and
-- matching_candidates.outcome_by (human-gate AUDIT columns — the join to
-- users is an admin-plane read, never a hot path), and the desk_id FKs on
-- cargo_orders/outreach_log (0032's (tenant_id, desk_id) composites already
-- serve the desk-scoped board reads; a desks-row delete is a once-a-quarter
-- operation). The tenant_id FKs are covered by existing tenant-leading
-- indexes (messages_tenant_idx, evidence_lookup_idx, cargo_orders_desk_idx /
-- cargo_orders_heard_dedup, outreach_log_desk_idx,
-- matching_candidates_outcome_idx).

create index if not exists cargo_orders_load_port_idx
  on cargo_orders (load_port) where load_port is not null;
create index if not exists cargo_orders_disch_port_idx
  on cargo_orders (disch_port) where disch_port is not null;

create index if not exists outreach_log_counterparty_idx
  on outreach_log (counterparty_id) where counterparty_id is not null;
create index if not exists outreach_log_order_idx
  on outreach_log (cargo_order_id) where cargo_order_id is not null;
create index if not exists outreach_log_imo_idx
  on outreach_log (imo) where imo is not null;
create index if not exists outreach_log_contact_idx
  on outreach_log (contact_id) where contact_id is not null;

create index if not exists matching_candidates_imo_idx
  on matching_candidates (imo) where imo is not null;

-- chat_messages is partitioned: one index on the parent propagates to every
-- existing and future monthly partition — that is the whole reason the
-- partition-child class above is declined.
create index if not exists chat_messages_tenant_idx
  on chat_messages (tenant_id, created_at);

-- ── 2. auth_rls_initplan (32 tables): the hot read tables' policies ──
-- RLS evaluated current_tenant_id()/auth.role() PER ROW. The mechanical fix:
-- wrap the call as (select …) so Postgres plans it once per query. Only the
-- hot read tables are re-created here (vessels, cargo_orders, contacts,
-- companies, vessel_contacts, company_contacts, matching_runs,
-- matching_candidates, outreach_log, messages, evidence) — the same policies,
-- same command scopes, the call wrapped; nothing else about them changes.
-- The remaining tables' policies keep their shape until their own pass — a
-- reviewable diff beats a book-rewrite. The migrations lint now PINS the
-- wrapped shape for every create policy from this migration on
-- (tests/migrations.test.ts), so the unwrapped form cannot regrow.

-- vessels (0001's reference-plane read_all; auth.role() is an initplan call too)
drop policy if exists read_all on vessels;
create policy read_all on vessels for select using ((select auth.role()) = 'authenticated');

-- the 0001 tenant_isolation set (FOR ALL — no command scope, as created)
drop policy if exists tenant_isolation on cargo_orders;
create policy tenant_isolation on cargo_orders using (tenant_id = (select current_tenant_id()));
drop policy if exists tenant_isolation on contacts;
create policy tenant_isolation on contacts using (tenant_id = (select current_tenant_id()));
drop policy if exists tenant_isolation on companies;
create policy tenant_isolation on companies using (tenant_id = (select current_tenant_id()));
drop policy if exists tenant_isolation on messages;
create policy tenant_isolation on messages using (tenant_id = (select current_tenant_id()));
drop policy if exists tenant_isolation on evidence;
create policy tenant_isolation on evidence using (tenant_id = (select current_tenant_id()));

-- 0014's matching plane (FOR ALL, as created)
drop policy if exists tenant_isolation on matching_runs;
create policy tenant_isolation on matching_runs using (tenant_id = (select current_tenant_id()));
drop policy if exists tenant_isolation on matching_candidates;
create policy tenant_isolation on matching_candidates using (tenant_id = (select current_tenant_id()));

-- 0070 / 0113 / 0026's SELECT-scoped reads (DML stays revoked — untouched here)
drop policy if exists tenant_read on vessel_contacts;
create policy tenant_read on vessel_contacts for select using (tenant_id = (select current_tenant_id()));
drop policy if exists tenant_read on company_contacts;
create policy tenant_read on company_contacts for select using (tenant_id = (select current_tenant_id()));
drop policy if exists tenant_read on outreach_log;
create policy tenant_read on outreach_log for select using (tenant_id = (select current_tenant_id()));

-- ── 3. UNUSED INDEXES (159 lints): reviewed, NO DROPS. ──
-- The drop rule for this file: only an index PROVABLY redundant from the
-- codebase alone (an exact duplicate, or a strict prefix of a covering
-- unique) on a table visible as write-hot here (the evidence/messages
-- partition families) may drop without pg_stat evidence. Reviewed the
-- tracked DDL: messages carries its PK (id, received_at) plus seven task-
-- pinned indexes (tenant feed, thread assembly, the pending claim partial,
-- folder, sender mining, outreach join, provider-id dedup); evidence carries
-- lookup + imo + the 0049 private partials. No exact duplicates, no
-- unique-covered prefixes — NOTHING meets the bar, so nothing drops. The
-- remaining ~150 lints are partition-multiplied counts of those same parents'
-- indexes plus cold-plane tables; cutting them on an advisor's say-so, without
-- pg_stat_user_indexes per-index evidence, is how a covering index dies the
-- week before its read path gets hot. When in doubt, don't drop — recorded.
--
-- ── 4. no_primary_key on the vessel_positions partitions: INTENDED. ──
-- Recorded so nobody "fixes" it: the partitions are append-mostly fix stores;
-- the real dedup key is the unique (imo, ts) index
-- (vessel_positions_imo_ts_uidx, 0074) present on parent and every partition.
-- A per-partition surrogate PK would be a second write cost for zero
-- integrity. No DDL.
--
-- ── 5. _bak_*_20260805 (4 tables, ~10k rows): NOT dropped — Artem's nod. ──
-- The 2026-08-05 repair is 18 days settled, but these are the rollback
-- position. After Artem's nod, uncomment:
--
-- do $$
-- declare bak record;
-- begin
--   for bak in
--     select c.relname
--     from pg_class c
--     join pg_namespace n on n.oid = c.relnamespace
--     where n.nspname = 'public' and c.relkind = 'r'
--       and c.relname like '\_bak\_%\_20260805'
--   loop
--     execute format('drop table %I', bak.relname);
--   end loop;
-- end $$;
--
-- evidence_v04_archive and vessel_aliases_junk_archive STAY regardless —
-- they are reversibility ledgers, not repair debris.
