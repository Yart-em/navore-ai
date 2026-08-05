/**
 * X30.3-followup — the graph writer's keep-up loop: (extracted_at, id)
 * keyset, watermark persisted PER COMPLETED PAGE. Copilot measured 10/10
 * consecutive FUNCTION_INVOCATION_TIMEOUTs when the watermark only advanced
 * at completion — every timeout restarted the same batch from the same mark.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runGraphUpdate } from "../lib/mining/graph";

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; matched?: { id: string }[] };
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
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.limit = (n: number) => { limitN = n; return chain(); };
      const filtered = () => {
        const out = rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          if (m === "gt") return String(r[col] ?? "") > String(v);
          if (m === "gte") return String(r[col] ?? "") >= String(v);
          if (m === "or") {
            const mm = /id\.gt\.([^\s,)]+)/i.exec(String(col));
            if (!mm) return true;
            const idx = rows.findIndex((x) => x.id === mm[1]);
            return rows.indexOf(r) > idx;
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
        if (uk && rows.some((r) => String(r[uk]) === String((p as Record<string, unknown>)[uk]))) return { message: "dup", code: "23505" };
        return null;
      };
      b.insert = (p: unknown) => {
        rec.op = "insert"; rec.payload = p;
        const err = insertError(p);
        (rec as Op & { insertError?: unknown }).insertError = err;
        if (!err) rows.push(p as never);
        return chain();
      };
      b.upsert = (p: unknown) => {
        rec.op = "upsert"; rec.payload = p;
        const row = p as Record<string, unknown>;
        const ix = rows.findIndex((r) => r.tenant_id === row.tenant_id);
        if (ix >= 0) rows[ix] = { ...rows[ix], ...row };
        else rows.push(row as never);
        return chain();
      };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); }; // matched at await-time
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert") return Promise.resolve({ data: null, error: (rec as Op & { insertError?: unknown }).insertError ?? null }).then(ok);
        if (rec.op === "upsert") return Promise.resolve({ data: null, error: null }).then(ok);
        if (rec.op === "update") {
          const matched = filtered();
          rec.matched = matched.map((r) => ({ ...r })) as { id: string }[];
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: rec.matched, error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops, tables };
}

function ev(id: string, extractedAt: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, tenant_id: "t-1", fact_type: "open_tonnage",
    payload: { subject: "MV ALPHA", dwt: 56000, value: null },
    imo: 9000001, source_message_id: `msg-${id}`, observed_at: "2026-08-01T09:00:00Z",
    extracted_at: extractedAt, logical_source_id: null, ...over,
  };
}

function graphHarness(evidence: Record<string, unknown>[]) {
  const messages = evidence.map((e) => ({
    id: e.source_message_id, tenant_id: "t-1", sender: "broker@grain.co",
    channel: "email", is_own_origin: false, received_at: "2026-08-01T09:00:00Z",
  }));
  return fakeDb({
    evidence,
    messages,
    contacts: [{ id: "c-1", tenant_id: "t-1", company_id: null, channel_ids: { email: [{ v: "broker@grain.co" }], wa: [] } }],
    companies: [],
    vessel_contacts: [],
    vessel_positions: [],
    logical_sources: [],
    mining_cursor: [],
    audit_log: [],
  });
}

test("X30.3-followup: the keep-up loop pages to the end, persists the watermark per page, and a re-run processes NOTHING twice", async () => {
  const h = graphHarness([
    ev("e-001", "2026-08-01T10:00:00Z"),
    ev("e-002", "2026-08-01T11:00:00Z"),
    ev("e-003", "2026-08-01T12:00:00Z"),
  ]);
  const s1 = await runGraphUpdate("t-1", h.client as never, { pageSize: 2 });
  assert.equal(s1.evidence_scanned, 3);
  assert.equal(s1.links_written, 3);
  const upserts = h.ops.filter((o) => o.table === "mining_cursor" && o.op === "upsert");
  assert.equal(upserts.length, 2, "one watermark write per completed page — a kill between pages loses at most one page");
  const cursor = h.tables.mining_cursor[0];
  assert.equal(cursor.graphed_before, "2026-08-01T12:00:00Z");
  assert.equal(cursor.graphed_last_id, "e-003");

  // the second run resumes from the cursor: nothing left, nothing re-walked
  const s2 = await runGraphUpdate("t-1", h.client as never, { pageSize: 2 });
  assert.equal(s2.evidence_scanned, 0);
  assert.equal(s2.links_written, 0);
  assert.equal(h.tables.vessel_contacts.length, 3, "no row was processed twice — n_observations never double-counts");
  assert.ok(h.tables.vessel_contacts.every((r) => (r.n_observations as number) === 1));
});

test("X30.3-followup: rows sharing one extracted_at resume EXACTLY on the id half of the keyset — no tie lost", async () => {
  const h = graphHarness([
    ev("e-001", "2026-08-01T10:00:00Z"),
    ev("e-002", "2026-08-01T10:00:00Z"), // same second — a strict `>` watermark would lose it at a page break
  ]);
  const s = await runGraphUpdate("t-1", h.client as never, { pageSize: 1 });
  assert.equal(s.evidence_scanned, 2);
  assert.equal(s.links_written, 2, "the tied row is processed, not skipped at the page boundary");
  assert.equal(h.tables.mining_cursor[0].graphed_last_id, "e-002");
});

test("X30.3-followup: a spent deadline does no work and moves no watermark — the resume is clean", async () => {
  const h = graphHarness([ev("e-001", "2026-08-01T10:00:00Z")]);
  const s = await runGraphUpdate("t-1", h.client as never, { pageSize: 2, deadlineMs: 0 });
  assert.equal(s.evidence_scanned, 0);
  assert.equal(h.ops.filter((o) => o.table === "mining_cursor" && o.op === "upsert").length, 0);
  assert.equal(h.tables.mining_cursor.length, 0);
});

test("X30.3-followup: logical_sources backfills ONE update per signature group, not one per evidence row", async () => {
  const rows = [
    ev("e-001", "2026-08-01T10:00:00Z", { imo: null }),
    ev("e-002", "2026-08-01T11:00:00Z", { imo: null, source_message_id: "msg-e-002" }),
  ];
  // identical subject + observed day + value ⇒ ONE logical source
  const h = graphHarness(rows);
  await runGraphUpdate("t-1", h.client as never, { pageSize: 10 });
  const evUpdates = h.ops.filter((o) => o.table === "evidence" && o.op === "update");
  assert.equal(evUpdates.length, 1, "the per-id write loop was ~300 sequential round trips a batch — now one per group");
  assert.equal((evUpdates[0].matched ?? []).length, 2, "both evidence rows of the group are backfilled by the single update");
  assert.equal(h.tables.logical_sources.length, 1);
});
