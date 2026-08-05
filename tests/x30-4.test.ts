/**
 * X30.4 — the production starvation repair: the claim-path zombie wedge, the
 * sender backfill from raws, and the survivor materialization. Executed
 * against fake dbs and a stubbed R2 read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { claimMessage, type BatchStats } from "../lib/pipeline/extract";
import { materializeSender } from "../lib/mining/mine";

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>, opts: { insertErrors?: Record<string, { message: string; code?: string }>; uniqueOn?: Record<string, string> } = {}) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "limit", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      const filtered = () =>
        rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "neq") return String(r[col]) !== String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          return true;
        }));
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: { ...(rec.payload as Record<string, unknown>), id: "new-1" }, error: opts.insertErrors?.[table] ?? null }
        : { data: filtered()[0] ?? null, error: null });
      const insertError = (p: unknown) => {
        if (opts.insertErrors?.[table]) return opts.insertErrors[table];
        const uk = opts.uniqueOn?.[table];
        if (uk && rows.some((r) => String(r[uk]) === String((p as Record<string, unknown>)[uk]))) {
          return { message: "duplicate key", code: "23505" };
        }
        return null;
      };
      b.insert = (p: unknown) => {
        rec.op = "insert"; rec.payload = p;
        // The constraint is checked ONCE, at insert-time — re-evaluating at
        // await-time would find the just-pushed row itself and self-conflict
        // (the first claim into an empty unique table read as a 23505).
        const err = insertError(p);
        (rec as Op & { insertError?: unknown }).insertError = err;
        if (!err) rows.push(p as never);
        return chain();
      };
      b.update = (p: unknown) => {
        rec.op = "update"; rec.payload = p;
        // Matching is DEFERRED to await-time: supabase-js applies the chained
        // .eq()/.in()/.is() filters when the query is SENT — a fake that
        // matches at update()-time counts every row (X28.5 cross-tenant catch).
        return chain();
      };
      b.delete = () => { rec.op = "delete"; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert" || rec.op === "upsert") {
          return Promise.resolve({ data: null, error: (rec as Op & { insertError?: unknown }).insertError ?? null }).then(ok);
        }
        if (rec.op === "update") {
          const matched = filtered();
          // the matched rows as they were BEFORE the mutation (a post-update
          // re-filter would see the mutated state and count zero)
          (rec as Op & { matched?: unknown[] }).matched = matched.map((r) => ({ ...r }));
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: (rec as Op & { matched?: unknown[] }).matched ?? [], error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops };
}

const STATS = (): BatchStats => ({
  scanned: 0, claimed: 0, quarantined: 0, triaged: 0, evidence_written: 0,
  skipped_already: 0, missing_raw: 0, dead_letters: 0, zombies_repaired: 0, errors: [],
});

test("X30.4.1: a completed run with no processed_at is repaired inline — the wedge is dead", async () => {
  const db = fakeDb({
    extraction_runs: [{ message_id: "m-z", started_at: "2026-08-04T10:00:00Z", completed_at: "2026-08-04T10:05:00Z", attempts: 1 }],
    messages: [{ id: "m-z", processed_at: null }],
  }, { uniqueOn: { extraction_runs: "message_id" } });
  // the claim insert 23505s (the run row exists) — then the repair fires
  const stats = STATS();
  const claimed = await claimMessage(db.client as never, "m-z", stats);
  assert.equal(claimed, false, "never re-claimed");
  assert.equal(stats.zombies_repaired, 1);
  const msg = db.ops.find((o) => o.table === "messages" && o.op === "update")!.payload as Record<string, unknown>;
  assert.equal(msg.processed_at, "2026-08-04T10:05:00Z", "the message is marked from the run's own completion — the scan moves past it");
});

test("X30.4.1: a dead-lettered message is marked too — terminal, never re-scanned forever", async () => {
  const db = fakeDb({
    extraction_runs: [{ message_id: "m-p", started_at: "2026-08-01T10:00:00Z", completed_at: null, attempts: 2 }],
    messages: [{ id: "m-p", processed_at: null }],
  }, { uniqueOn: { extraction_runs: "message_id" } });
  const stats = STATS();
  await claimMessage(db.client as never, "m-p", stats);
  assert.equal(stats.dead_letters, 1, "the third strike dead-letters");
  const msg = db.ops.find((o) => o.table === "messages" && o.op === "update")!.payload as Record<string, unknown>;
  assert.ok(msg.processed_at, "the poison message leaves the scan queue");
});

test("X30.4.1: a fresh claim still wins; a live claim by someone else still loses", async () => {
  const db = fakeDb({ extraction_runs: [], messages: [] });
  const stats = STATS();
  assert.equal(await claimMessage(db.client as never, "m-new", stats), true);
  const busy = fakeDb({
    extraction_runs: [{ message_id: "m-live", started_at: new Date().toISOString(), completed_at: null, attempts: 0 }],
    messages: [{ id: "m-live", processed_at: null }],
  }, { uniqueOn: { extraction_runs: "message_id" } });
  const stats2 = STATS();
  assert.equal(await claimMessage(busy.client as never, "m-live", stats2), false, "in-flight and fresh — claimed by someone else");
  assert.equal(stats2.zombies_repaired, 0, "a live claim is not a zombie");
});

test("X30.4.3: a judged-maritime sender materializes once, idempotent on the channel", async () => {
  const db = fakeDb({ contacts: [] });
  const existing = new Map<string, string>();
  assert.equal(await materializeSender(db.client as never, "t-1", "broker@grain.co", "email", existing), true);
  assert.equal(await materializeSender(db.client as never, "t-1", "broker@grain.co", "email", existing), false, "the second write is a no-op");
  const insert = db.ops.find((o) => o.table === "contacts" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(insert.source, "unipile");
  assert.equal((insert.channel_ids as { email: { v: string }[] }).email[0].v, "broker@grain.co");
  assert.equal(insert.confirmed_by_user, false, "data, never permission (F5 unchanged)");
  // chat senders key on digits
  assert.equal(await materializeSender(db.client as never, "t-1", "+90 532 616 55 63", "whatsapp", existing), true);
  assert.equal(await materializeSender(db.client as never, "t-1", "905326165563", "whatsapp", existing), false, "the digit key collapses formats");
  assert.equal(await materializeSender(db.client as never, "t-1", "123", "whatsapp", existing), false, "a 3-digit handle is not a phone");
});
