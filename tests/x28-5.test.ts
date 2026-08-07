/**
 * X28.5 — the extraction admission gate + keep-up cadence. LLM extraction
 * spend is proportional to genuine counterparty traffic only: suppressed and
 * non-maritime senders are marked processed with zero LLM; unmined senders
 * are held for the mining lane; the hourly run loops until the eligible
 * queue is empty.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { admitSender, channelKeys, loadSenderGate, type SenderGate } from "../lib/pipeline/extract-admission";
import { runExtractionBatch, type BatchStats } from "../lib/pipeline/extract";

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>, opts: { uniqueOn?: Record<string, string> } = {}) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like", "range"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select", "range"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.limit = (n: number) => { limitN = n; return chain(); };
      const filtered = () => {
        const out = rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          if (m === "gte") return String(r[col] ?? "") >= String(v);
          if (m === "or") {
            // the keyset cursor: `received_at.gt.X,and(received_at.eq.X,id.gt.Y)`
            const s = String(col);
            const mm = /id\.gt\.([^\s,)]+)/i.exec(s);
            if (mm) {
              const idx = rows.findIndex((x) => x.id === mm[1]);
              return rows.indexOf(r) > idx;
            }
            // the X42.13 hold window: `gate_held_until.is.null,gate_held_until.lte.ISO`
            const hm = /gate_held_until\.lte\.([^\s,)]+)/.exec(s);
            if (hm) {
              const v2 = (r.triage_labels as { gate_held_until?: string } | null)?.gate_held_until;
              return v2 == null || v2 <= hm[1];
            }
            return true;
          }
          return true;
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: { ...(rec.payload as Record<string, unknown>), id: "new-1" }, error: null }
        : { data: filtered()[0] ?? null, error: null });
      const insertError = (p: unknown) => {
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
        // .eq()/.in()/.is() filters when the query is SENT, and a fake that
        // matches at update()-time lies — every row "matches" and counts pass
        // coincidentally (caught by the X28.5 cross-tenant test).
        return chain();
      };
      b.delete = () => { rec.op = "delete"; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert") return Promise.resolve({ data: null, error: (rec as Op & { insertError?: unknown }).insertError ?? null }).then(ok);
        if (rec.op === "update") {
          const matched = filtered();
          // the matched rows as they were BEFORE the mutation (a post-update
          // re-filter would see the mutated state and count zero)
          (rec as Op & { matched?: unknown[] }).matched = matched.map((r) => ({ ...r }));
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: (rec as Op & { matched?: unknown[] }).matched ?? [], error: null }).then(ok);
        }
        if (rec.op === "delete") return Promise.resolve({ data: null, error: null }).then(ok);
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops, tables };
}

// ── the pure gate ──

test("X42.26: the INVERTED admission — suppressed marked, non-maritime marked, EVERYTHING else admitted (contacts are not an input)", () => {
  const gate: SenderGate = { truncated: [],
    suppressed: new Map([
      ["spam@newsletter.io", "domain-scope junk sender"],
      ["cascade@judged.co", "cascade stage 3 — not maritime (a florist's newsletter)"],
    ]),
  };
  assert.deepEqual(admitSender({ sender: "spam@newsletter.io", is_own_origin: false }, gate),
    { admit: false, action: "mark", reason: "suppressed_sender" });
  assert.deepEqual(admitSender({ sender: "cascade@judged.co", is_own_origin: false }, gate),
    { admit: false, action: "mark", reason: "nonmaritime_sender" }, "the stage-3 reason text is the split");
  // the doctrine change: a never-before-seen sender is ADMITTED — the first
  // message from a fresh address is the most valuable inbound class there is
  assert.deepEqual(admitSender({ sender: "stranger@unknown.co", is_own_origin: false }, gate),
    { admit: true, reason: "default" });
  assert.deepEqual(admitSender({ sender: "Broker@Grain.co", is_own_origin: false }, gate),
    { admit: true, reason: "default" }, "on the book or not — admitted");
  assert.deepEqual(admitSender({ sender: "+90 532 616 55 63", is_own_origin: false }, gate),
    { admit: true, reason: "default" });
});

test("X42.26: own-origin bypasses the gate even when the sender is suppressed; no-sender admits apart", () => {
  const gate: SenderGate = { suppressed: new Map([["desk@own.co", "fat-fingered suppression"]]), truncated: [] };
  assert.deepEqual(admitSender({ sender: "desk@own.co", is_own_origin: true }, gate),
    { admit: true, reason: "own_origin" }, "the desk's own traffic is never gated — the X27.2 corpus");
  assert.deepEqual(admitSender({ sender: null, is_own_origin: false }, gate),
    { admit: true, reason: "no_sender" });
  assert.deepEqual(channelKeys("+90 532 616 55 63").sort(), ["+90 532 616 55 63", "905326165563"]);
  assert.deepEqual(channelKeys("broker@grain.co"), ["broker@grain.co"]);
});

test("X42.26: loadSenderGate reads ONLY the ignore list, paginated, both key forms", async () => {
  const db = fakeDb({
    contact_suppression: [
      { tenant_id: "t-1", channel_id: "+90 532 616 55 63", reason: "cascade stage 3 — not maritime", cleared_at: null },
      { tenant_id: "t-1", channel_id: "gone@cleared.co", reason: "old", cleared_at: "2026-01-01T00:00:00Z" },
    ],
    contacts: [
      // deliberately PRESENT — the inverted gate must not read them at all
      { id: "c1", tenant_id: "t-1", channel_ids: { wa: [{ v: "+90 555 111 22 33" }], email: [{ v: "broker@grain.co" }], tg: [] } },
    ],
  });
  const gate = await loadSenderGate(db.client as never, "t-1");
  assert.ok(gate.suppressed.has("+90 532 616 55 63"));
  assert.ok(gate.suppressed.has("905326165563"), "the digit form is derived — a format difference never reopens the gate");
  assert.ok(!gate.suppressed.has("gone@cleared.co"), "a cleared suppression is no suppression");
  assert.ok(!db.ops.some((o) => o.table === "contacts"), "contacts are NOT an admission input anymore — the 1,000-of-5,053 silent truncation class is dead");
  assert.ok(db.ops.some((o) => o.table === "contact_suppression"), "the ignore list IS read");
});

// ── the batch integration ──

function msg(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, tenant_id: "t-1", raw_ref: `r2/${id}`, received_at: `2026-08-0${id.replace(/\D/g, "").padStart(1, "1")}T10:00:00Z`,
    direction: "inbound", is_own_origin: false, sender: "broker@grain.co", processed_at: null, ...over,
  };
}

function batchHarness(rows: Record<string, unknown>[], extraTables: Record<string, Record<string, unknown>[]> = {}) {
  const db = fakeDb({
    messages: rows,
    extraction_runs: [],
    audit_log: [],
    contact_suppression: [],
    contacts: [],
    ...extraTables,
  }, { uniqueOn: { extraction_runs: "message_id" } });
  const processed: string[] = [];
  const processOne = (_db: never, m: { id: string }, stats: BatchStats) => {
    processed.push(m.id);
    stats.evidence_written++;
    return Promise.resolve();
  };
  return { db, processed, processOne };
}

test("X42.26 batch: gate marks the ignore list zero-LLM, EVERYTHING else reaches the model — the stranger included", async () => {
  const h = batchHarness([
    msg("m1", { sender: "spam@newsletter.io", received_at: "2026-08-01T10:00:00Z" }),
    msg("m2", { sender: "cascade@judged.co", received_at: "2026-08-01T11:00:00Z" }),
    msg("m3", { sender: "stranger@unknown.co", received_at: "2026-08-01T12:00:00Z" }),
    msg("m4", { sender: "broker@grain.co", received_at: "2026-08-01T13:00:00Z" }),
    msg("m5", { sender: "desk@own.co", is_own_origin: true, received_at: "2026-08-01T14:00:00Z" }),
    msg("m6", { sender: null, received_at: "2026-08-01T15:00:00Z" }),
  ], {
    contact_suppression: [
      { tenant_id: "t-1", channel_id: "spam@newsletter.io", reason: "user blacklisted", cleared_at: null },
      { tenant_id: "t-1", channel_id: "cascade@judged.co", reason: "cascade stage 3 — not maritime (florist)", cleared_at: null },
    ],
  });
  const stats = await runExtractionBatch(25, { dbOverride: h.db.client as never, processOne: h.processOne as never });
  assert.equal(stats.pages, 1);
  assert.equal(stats.gated_suppressed, 1);
  assert.equal(stats.gated_nonmaritime, 1);
  assert.equal(stats.admitted_own_origin, 1);
  assert.equal(stats.admitted_no_sender, 1);
  assert.equal(stats.held_unmined ?? 0, 0, "the hold state is DELETED — nothing waits on mining");
  assert.deepEqual(h.processed.sort(), ["m3", "m4", "m5", "m6"], "the STRANGER reaches the model now — the doctrine change, observable");
  const rows = h.db.ops.filter((o) => o.table === "messages" && o.op === "update");
  const gated = rows
    .map((r) => (r.payload as { triage_labels?: { labels?: string[] } }).triage_labels?.labels?.[0])
    .filter(Boolean)
    .sort();
  assert.deepEqual(gated, ["nonmaritime_sender", "suppressed_sender"]);
  // and NO row carries a hold
  assert.ok(!rows.some((r) => (r.payload as { triage_labels?: { gate_held_until?: string } }).triage_labels?.gate_held_until), "no hold mark exists anymore");
});

test("X28.5 batch: loop mode pages until the eligible queue is empty — every admitted row is claimed, none stranded", async () => {
  const rows = Array.from({ length: 12 }, (_, i) =>
    msg(`m${String(i + 1).padStart(2, "0")}`, { received_at: `2026-08-01T${String(i).padStart(2, "0")}:30:00Z` }));
  const h = batchHarness(rows, {
    contacts: [{ id: "c1", tenant_id: "t-1", channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } }],
  });
  const stats = await runExtractionBatch(1, { loop: true, deadlineMs: 60_000, dbOverride: h.db.client as never, processOne: h.processOne as never });
  assert.equal(stats.pages, 2, "pageSize 10 → 12 rows is exactly two pages");
  assert.equal(stats.claimed, 12);
  assert.equal(h.processed.length, 12, "loop mode claims every admitted row in the page — the claim cap cannot strand admitted rows behind the keyset");
  assert.equal(stats.skipped_already, 0);
});

test("X28.5 batch: single-shot mode keeps the old cap — the unclaimed stay pending for the next run", async () => {  const h = batchHarness([
    msg("m1", { received_at: "2026-08-01T10:00:00Z" }),
    msg("m2", { received_at: "2026-08-01T11:00:00Z" }),
    msg("m3", { received_at: "2026-08-01T12:00:00Z" }),
  ], {
    contacts: [{ id: "c1", tenant_id: "t-1", channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } }],
  });
  const stats = await runExtractionBatch(2, { dbOverride: h.db.client as never, processOne: h.processOne as never });
  assert.equal(stats.pages, 1);
  assert.equal(stats.claimed, 2);
  assert.equal(stats.skipped_already, 1, "row three waits for the next run — no cursor strands it in single-shot mode");
});

test("X28.5 batch: a spent deadline does no work — named, not silent", async () => {
  const h = batchHarness([msg("m1")], {
    contacts: [{ id: "c1", tenant_id: "t-1", channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } }],
  });
  const stats = await runExtractionBatch(25, { loop: true, deadlineMs: 0, dbOverride: h.db.client as never, processOne: h.processOne as never });
  assert.equal(stats.pages, 0);
  assert.equal(stats.scanned, 0);
  assert.equal(h.processed.length, 0);
});

test("X42.26 batch: the hold window is DEAD — a 'held' row re-enters the scan and is processed", async () => {
  const rows = [
    msg("m1", { sender: "stranger@unknown.co", received_at: "2026-08-01T10:00:00Z", created_at: "2026-08-05T10:00:00Z" }),
    msg("m2", { sender: "broker@grain.co", received_at: "2026-08-01T11:00:00Z", created_at: "2026-08-05T10:01:00Z" }),
  ];
  const h = batchHarness(rows, {});
  // a legacy hold mark from the pre-inversion era — the scan must not honor it
  const m1Row = h.db.tables.messages.find((r) => r.id === "m1")!;
  m1Row.triage_labels = { gate: "held_unmined", gate_held_until: new Date(Date.now() + 3600_000).toISOString() };
  const s = await runExtractionBatch(25, { dbOverride: h.db.client as never, processOne: h.processOne as never });
  assert.deepEqual(h.processed.sort(), ["m1", "m2"], "the legacy-held stranger is claimed and processed — the 15,208 drain exactly this way");
  assert.equal(s.held_unmined ?? 0, 0);
});

test("X42.26 batch: cross-tenant isolation — one tenant's suppression never refuses another tenant's sender", async () => {
  const h = batchHarness([
    msg("m1", { tenant_id: "t-1", sender: "shared@broker.co", received_at: "2026-08-01T10:00:00Z" }),
    msg("m2", { tenant_id: "t-2", sender: "shared@broker.co", received_at: "2026-08-01T11:00:00Z" }),
  ], {
    contact_suppression: [{ tenant_id: "t-1", channel_id: "shared@broker.co", reason: "t-1 blacklisted", cleared_at: null }],
  });
  const stats = await runExtractionBatch(25, { dbOverride: h.db.client as never, processOne: h.processOne as never });
  assert.equal(stats.gated_suppressed, 1, "t-1's row is refused by t-1's own list");
  assert.deepEqual(h.processed, ["m2"], "t-2's same-address row is ADMITTED — never refused by t-1's list");
});

test("X42.26 batch: a gate-marked message's OPEN CLAIM completes — terminal, zero evidence, no zombie", async () => {
  const h = batchHarness([
    msg("m1", { sender: "spam@newsletter.io", received_at: "2026-08-01T10:00:00Z" }),
    msg("m2", { sender: "stranger@unknown.co", received_at: "2026-08-01T11:00:00Z" }),
  ], {
    contact_suppression: [{ tenant_id: "t-1", channel_id: "spam@newsletter.io", reason: "user blacklisted", cleared_at: null }],
    // an open claim from a pre-gate drain attempt — m1's must complete
    extraction_runs: [
      { message_id: "m1", started_at: "2026-08-01T09:00:00Z", completed_at: null, attempts: 1 },
    ],
  });
  await runExtractionBatch(25, { dbOverride: h.db.client as never, processOne: h.processOne as never });
  const completions = h.db.ops.filter((o) => o.table === "extraction_runs" && o.op === "update" &&
    (o.payload as { evidence_count?: number }).evidence_count === 0);
  assert.ok(completions.length >= 1, "the gate completes open claims on marked messages");
  const m1Claim = completions.some((o) => (o as Op & { matched?: { message_id?: string }[] }).matched?.some((r) => r.message_id === "m1"));
  assert.ok(m1Claim, "m1's claim is terminal — the message never re-enters the scan, nothing else would complete it");
  assert.deepEqual(h.processed, ["m2"], "and the stranger is claimed and processed (the inverted default)");
});
