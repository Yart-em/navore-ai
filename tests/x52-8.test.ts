/**
 * X52.8 — the hygiene migration (0123), from the 2026-08-23 advisor parse
 * (414 performance + 128 security lints). Pinned here: the hot FK handful
 * indexed with the partition-child class declined ONCE in the header; the
 * auth_rls_initplan wrap on the hot read tables' policies; the _bak tables
 * NOT dropped; no index dropped without codebase-provable redundancy; and
 * no_primary_key on vessel_positions partitions recorded as intended.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const mig = readFileSync(new URL("../supabase/migrations/0123_hygiene.sql", import.meta.url), "utf8");
/** Comments stripped — the lints' own convention: prose must never trip a structural pin. */
const code = mig.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");

test("X52.8: the hot FK handful is indexed, idempotently, partial where nullable", () => {
  assert.ok(mig.includes("X52.8"), "provenance");
  for (const idx of [
    /create index if not exists cargo_orders_load_port_idx\s+on cargo_orders \(load_port\) where load_port is not null;/,
    /create index if not exists cargo_orders_disch_port_idx\s+on cargo_orders \(disch_port\) where disch_port is not null;/,
    /create index if not exists outreach_log_counterparty_idx\s+on outreach_log \(counterparty_id\) where counterparty_id is not null;/,
    /create index if not exists outreach_log_order_idx\s+on outreach_log \(cargo_order_id\) where cargo_order_id is not null;/,
    /create index if not exists outreach_log_imo_idx\s+on outreach_log \(imo\) where imo is not null;/,
    /create index if not exists outreach_log_contact_idx\s+on outreach_log \(contact_id\) where contact_id is not null;/,
    /create index if not exists matching_candidates_imo_idx\s+on matching_candidates \(imo\) where imo is not null;/,
  ]) {
    assert.ok(idx.test(code), `missing or non-idempotent: ${idx.source.slice(0, 60)}`);
  }
  // chat_messages: ONE index on the partitioned parent — it propagates to
  // every monthly child, which is why the child class is declined
  assert.match(code, /create index if not exists chat_messages_tenant_idx\s+on chat_messages \(tenant_id, created_at\);/);
  assert.ok(!/on chat_messages_\d{4}/.test(code), "no per-partition indexes — the parent propagates");
});

test("X52.8: the partition-child FK class is declined ONCE in the header, and the cold FKs are named", () => {
  assert.match(mig, /DECLINED BY CLASS/i);
  assert.match(mig, /partitioned children inherit the parent's access pattern/i, "the one-paragraph class reason");
  for (const named of ["approved_by", "outcome_by", "desk_id"]) {
    assert.ok(mig.includes(named), `the declined cold FK ${named} is named in the header`);
  }
});

test("X52.8: the hot read tables' policies are re-created with the initplan wrap, same command scopes", () => {
  // FOR ALL tenant_isolation set (0001 + 0014 shapes preserved — no `for`)
  for (const t of ["cargo_orders", "contacts", "companies", "messages", "evidence", "matching_runs", "matching_candidates"]) {
    assert.match(code, new RegExp(`drop policy if exists tenant_isolation on ${t};`), `drop ${t}`);
    assert.match(
      code,
      new RegExp(`create policy tenant_isolation on ${t} using \\(tenant_id = \\(select current_tenant_id\\(\\)\\)\\);`),
      `wrapped re-create ${t}`,
    );
  }
  // SELECT-scoped reads keep their scope (0026's DML revocation is untouched)
  for (const t of ["vessel_contacts", "company_contacts", "outreach_log"]) {
    assert.match(code, new RegExp(`drop policy if exists tenant_read on ${t};`), `drop ${t}`);
    assert.match(
      code,
      new RegExp(`create policy tenant_read on ${t} for select using \\(tenant_id = \\(select current_tenant_id\\(\\)\\)\\);`),
      `wrapped re-create ${t} for select`,
    );
  }
  // vessels' reference-plane read_all: auth.role() is an initplan call too
  assert.match(code, /drop policy if exists read_all on vessels;/);
  assert.match(code, /create policy read_all on vessels for select using \(\(select auth\.role\(\)\) = 'authenticated'\);/);
  // and NO unwrapped call survives anywhere in the file's live SQL
  assert.ok(!/current_tenant_id\(\)(?!\))/.test(code.replace(/\(select current_tenant_id\(\)\)/g, "")), "no bare current_tenant_id() in live SQL");
});

test("X52.8: no drops without proof — the 159-list is a recorded review decision, not a delete", () => {
  assert.ok(!/drop\s+index/i.test(code), "no index drops in live SQL");
  assert.match(mig, /NO DROPS/, "the decision is in the header");
  assert.match(mig, /pg_stat_user_indexes/, "the evidence bar is named");
  assert.match(mig, /[Ww]hen in doubt, don't drop/, "the doctrine is recorded");
});

test("X52.8: no_primary_key on vessel_positions partitions is recorded as intended — no DDL", () => {
  assert.match(mig, /no_primary_key/);
  assert.match(mig, /vessel_positions_imo_ts_uidx/, "the real dedup key is named");
  assert.ok(!/alter\s+table\s+vessel_positions/i.test(code), "no DDL against vessel_positions");
});

test("X52.8: the _bak_*_20260805 drops are commented out pending Artem's nod; the archives STAY", () => {
  assert.ok(!/drop\s+table/i.test(code), "nothing drops in live SQL");
  assert.match(mig, /Artem's nod/);
  assert.match(mig, /_bak\\_%\\_20260805|_bak_\*_20260805/, "the commented block targets the pattern");
  assert.match(mig, /--\s+do \$\$/, "the drop block exists but is commented out");
  assert.match(mig, /evidence_v04_archive and vessel_aliases_junk_archive STAY/, "the reversibility ledgers are named as staying");
});

test("X52.8: the apply-chunks copy is byte-identical", () => {
  const chunk = readFileSync(new URL("../supabase/apply-chunks/0123_hygiene.sql", import.meta.url), "utf8");
  assert.equal(chunk, mig);
});

test("X52.8: the migrations lint pins the initplan shape from 0123 on (the ratchet)", () => {
  const lint = readFileSync(new URL("../tests/migrations.test.ts", import.meta.url), "utf8");
  assert.match(lint, /INITPLAN_GATE\s*=\s*123/, "forward-only from this migration");
  assert.match(lint, /initplanProblems/, "the predicate exists and is shared with its own biting test");
  assert.match(lint, /auth_rls_initplan/);
});
