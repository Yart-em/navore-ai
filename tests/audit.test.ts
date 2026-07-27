import { test } from "node:test";
import assert from "node:assert/strict";
import { appendAuditLog } from "../lib/audit";
import type { SupabaseClient } from "@supabase/supabase-js";

/** appendAuditLog: the tenant_id column is promoted from the explicit arg or
 *  the payload — ~40 call sites wrote tenant-NULL into an RLS-scoped ledger. */

const fakeDb = (failWith: string | null = null) => {
  const inserts: Record<string, unknown>[] = [];
  const db = {
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push({ table, ...row });
        return Promise.resolve({ error: failWith ? { message: failWith } : null });
      },
    }),
  } as unknown as SupabaseClient;
  return { db, inserts };
};

test("explicit tenantId wins and lands in the column", async () => {
  const { db, inserts } = fakeDb();
  await appendAuditLog(db, "admin:set_role", { user_id: "u1", role: "owner" }, "tenant-1");
  assert.equal(inserts[0].tenant_id, "tenant-1");
});

test("no explicit arg: tenant_id is promoted from the payload", async () => {
  const { db, inserts } = fakeDb();
  await appendAuditLog(db, "matching:run", { tenant_id: "tenant-2", cargo_order_id: "c" });
  assert.equal(inserts[0].tenant_id, "tenant-2");
});

test("explicit arg beats a conflicting payload value", async () => {
  const { db, inserts } = fakeDb();
  await appendAuditLog(db, "x:y", { tenant_id: "payload-tenant" }, "explicit-tenant");
  assert.equal(inserts[0].tenant_id, "explicit-tenant");
});

test("a genuinely cross-tenant worker entry stays NULL — never a guessed tenant", async () => {
  const { db, inserts } = fakeDb();
  await appendAuditLog(db, "worker:extract", { batch_limit: 5, stats: { claimed: 3 } });
  assert.equal(inserts[0].tenant_id, null);
});

test("audit failure throws — a missing record of real work is never silent", async () => {
  const { db } = fakeDb("relation does not exist");
  await assert.rejects(appendAuditLog(db, "worker:x", {}), /audit append failed for worker:x/);
});
