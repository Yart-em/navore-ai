/**
 * X52.1 — `message_receipts` sat at ZERO rows for nineteen days
 * (2026-08-04 → 2026-08-23) against 566 sends in outreach_log, while the
 * table, the webhook split, and the provider_event_id dedup all existed.
 *
 * The dead leg, traced live 2026-08-23: the receipts handler joined mail
 * events on `outreach_log.meta->>tracking_id` ALONE and never read the
 * `label` — the correlation handle every tracked send arms as
 * `tracking_options.label = outreach_log.id` (lib/outreach/send.ts), echoed
 * back verbatim on every mail event. Any event whose tracking_id failed to
 * byte-match the stored meta key was dropped as "not a message we sent" —
 * 200, no row, no trace. The fix resolves the label FIRST (uuid-guarded),
 * the tracking_id join stays as the fallback. These tests EXECUTE the fixed
 * leg, the dedup on it, the detector, and the /comms disclosure.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { handleTracking } from "../lib/unipile-tracking";
import { detectReceiptsFlowing } from "../lib/ops/detect";
import { RECEIPTS_FLOWING_WINDOW_HOURS } from "../lib/ops/thresholds";
import { assembleComms, RECEIPTS_MEASURED_FROM } from "../lib/comms/assemble";

const SECRET = "s".repeat(48);
let savedSecret: string | undefined;
beforeEach(() => { savedSecret = process.env.INGEST_WEBHOOK_SECRET; process.env.INGEST_WEBHOOK_SECRET = SECRET; });
afterEach(() => {
  if (savedSecret === undefined) delete process.env.INGEST_WEBHOOK_SECRET;
  else process.env.INGEST_WEBHOOK_SECRET = savedSecret;
});

/* ── a fake that APPLIES the join filters — the label-join assertions are
 *  vacuous on a fake that returns rows[0] regardless of the eq ── */
type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; columns: string[] | null };

function jsonPathValue(row: Record<string, unknown>, col: string): unknown {
  const m = /^(\w+)->>(\w+)$/.exec(col);
  if (!m) return row[col];
  const parent = row[m[1]];
  return parent && typeof parent === "object" ? (parent as Record<string, unknown>)[m[2]] : undefined;
}

function fakeDb(
  tables: Record<string, Record<string, unknown>[]>,
  opts: { insertErrors?: Record<string, { message: string; code?: string }> } = {},
) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [], columns: null };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte"]) {
        b[m] = (a?: unknown, c?: unknown) => {
          if (m === "select") rec.columns = typeof a === "string" ? a.split(",").map((s) => s.trim()).filter(Boolean) : null;
          else if (!["order", "limit"].includes(m)) rec.filters.push([m, String(a), c]);
          return chain();
        };
      }
      const filtered = () =>
        rows.filter((r) => rec.filters.every(([m, c, v]) => m !== "eq" || String(jsonPathValue(r, c)) === String(v)));
      const project = (r: Record<string, unknown>) => {
        if (!rec.columns || rec.columns.includes("*")) return r;
        const out: Record<string, unknown> = {};
        for (const c of rec.columns) if (c in r) out[c] = r[c];
        return out;
      };
      b.maybeSingle = () => Promise.resolve(rec.op === "insert"
        ? { data: null, error: opts.insertErrors?.[table] ?? null }
        : { data: filtered()[0] ? project(filtered()[0]) : null, error: null });
      b.single = b.maybeSingle;
      b.insert = (payload: unknown) => { rec.op = "insert"; rec.payload = payload; return chain(); };
      b.update = (payload: unknown) => { rec.op = "update"; rec.payload = payload; return chain(); };
      b.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => {
        if (rec.op === "insert") return Promise.resolve({ data: null, error: opts.insertErrors?.[table] ?? null }).then(ok, err);
        return Promise.resolve({ data: filtered().map(project), error: null }).then(ok, err);
      };
      return b;
    },
  };
  return { client, ops };
}

const OUTREACH_ID = "0a7eac40-0000-4000-8000-000000000001";
const OUTREACH = {
  id: OUTREACH_ID,
  tenant_id: "t-1",
  counterparty_id: "co-1",
  // the stored provider id does NOT match the event's — the pre-fix drop case
  meta: { draft: { subject: "s", text: "b" }, tracking_id: "trk-stored", to: "ops@owner.com" },
};

async function runTracking(tables: Parameters<typeof fakeDb>[0], body: unknown, opts?: Parameters<typeof fakeDb>[1]) {
  const db = fakeDb(tables, opts);
  const res = await handleTracking(
    new NextRequest("https://navore.test/api/webhooks/unipile/tracking", {
      method: "POST", headers: { "x-ingest-secret": SECRET }, body: JSON.stringify(body),
    }),
    () => db.client as never,
  );
  return { status: res.status, json: await res.json(), ops: db.ops };
}

const mailEvent = {
  event: "mail_opened", event_id: "s-x52", tracking_id: "trk-UNMATCHED",
  date: "2026-08-23T09:12:00Z", email_id: "em-1", account_id: "acc-1",
  ip: "1.2.3.4", user_agent: "Mozilla/5.0", label: OUTREACH_ID,
};

/* ── the fixed leg ─────────────────────────────────────────────────────── */

test("X52.1: a mail event whose tracking_id matches nothing is resolved BY THE LABEL and lands the ledger row", async () => {
  const r = await runTracking({ outreach_log: [OUTREACH], messages: [{ id: "msg-1", outreach_id: OUTREACH_ID, direction: "outbound" }] }, mailEvent);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, recorded: true, kind: "opened" });

  const firstRead = r.ops.find((o) => o.table === "outreach_log" && o.op === "select");
  const ff = firstRead!.filters.map(([m, c, v]) => `${m}:${c}=${String(v)}`);
  assert.ok(ff.includes(`eq:id=${OUTREACH_ID}`), `the label resolves first (X52.1): ${ff.join(", ")}`);

  const receipt = r.ops.find((o) => o.table === "message_receipts" && o.op === "insert");
  assert.ok(receipt, "the ledger of record gets the row — the pre-fix handler dropped this event");
  const p = receipt!.payload as Record<string, unknown>;
  assert.equal(p.outreach_id, OUTREACH_ID);
  assert.equal(p.tenant_id, "t-1");
  assert.equal(p.message_id, "msg-1");
  assert.equal(p.kind, "opened");
  assert.equal(p.provider_event_id, "s-x52", "the dedup key rides the vendor event_id unchanged");
  assert.equal(p.label, OUTREACH_ID);
});

test("X52.1: pre-fix shape pinned as the fallback boundary — a label-less event still joins on meta->>tracking_id, and an unmatched one drops clean", async () => {
  // fallback: no label → the tracking_id join (X25.2.3) does the work
  const fallback = await runTracking(
    { outreach_log: [OUTREACH], messages: [{ id: "msg-1", outreach_id: OUTREACH_ID, direction: "outbound" }] },
    { ...mailEvent, event_id: "s-f1", tracking_id: "trk-stored", label: undefined },
  );
  assert.deepEqual(fallback.json, { ok: true, recorded: true, kind: "opened" });
  const join = fallback.ops.find((o) => o.table === "outreach_log" && o.op === "select");
  const jf = join!.filters.map(([m, c, v]) => `${m}:${c}=${String(v)}`);
  assert.ok(jf.includes("eq:meta->>tracking_id=trk-stored"), `the provider-id join stays as the fallback: ${jf.join(", ")}`);

  // neither handle resolves → the honest drop, unchanged (never a 500 storm)
  const ghost = await runTracking(
    { outreach_log: [OUTREACH], ingested_events: [] },
    { ...mailEvent, event_id: "s-ghost", label: "00000000-0000-4000-8000-000000000000" },
  );
  assert.equal(ghost.status, 200);
  assert.deepEqual(ghost.json, { ok: true, recorded: false, reason: "not a message we sent" });
  assert.equal(ghost.ops.filter((o) => o.op === "insert").length, 0);
});

test("X52.1: a non-uuid label never touches the id column (a 400 there would 500 into a vendor retry storm) — it falls through to the tracking_id join", async () => {
  const r = await runTracking(
    { outreach_log: [OUTREACH], messages: [{ id: "msg-1", outreach_id: OUTREACH_ID, direction: "outbound" }] },
    { ...mailEvent, event_id: "s-junk", tracking_id: "trk-stored", label: "not-a-uuid" },
  );
  assert.deepEqual(r.json, { ok: true, recorded: true, kind: "opened" });
  const reads = r.ops.filter((o) => o.table === "outreach_log" && o.op === "select");
  assert.ok(!reads.some((o) => o.filters.some(([m, c]) => m === "eq" && c === "id")), "no eq on the uuid column with junk");
  assert.ok(reads.some((o) => o.filters.some(([m, c, v]) => m === "eq" && c === "meta->>tracking_id" && v === "trk-stored")));
});

test("X52.1: a replayed event on the label path is ONE receipt — 23505 is the dedup, the rollup reapplies, no double-write", async () => {
  const r = await runTracking(
    { outreach_log: [OUTREACH], messages: [{ id: "msg-1", outreach_id: OUTREACH_ID, direction: "outbound" }] },
    mailEvent,
    { insertErrors: { message_receipts: { message: "duplicate key", code: "23505" } } },
  );
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, recorded: true, dedup: true, kind: "opened" });
  assert.equal(r.ops.filter((o) => o.table === "message_receipts" && o.op === "insert").length, 1, "one insert attempt — the unique key absorbs the replay");
  const rollups = r.ops.filter((o) => o.table === "outreach_log" && o.op === "update");
  assert.equal(rollups.length, 1, "the rollup is reapplied on the replay (the L1 heal), never double-counted");
});

/* ── the /ops detector ─────────────────────────────────────────────────── */

test("X52.1: receipts_flowing — sends>0 with receipts=0 over 48h fires; receipts flowing stays quiet; no sends stays quiet", () => {
  const now = new Date("2026-08-23T12:00:00.000Z");

  const fired = detectReceiptsFlowing({ sends: 3, receipts: 0 }, now);
  assert.equal(fired.length, 1, "the 2026-08-23 audit state must page the cockpit, not wait for an audit");
  assert.equal(fired[0].detector, "receipts_flowing");
  // NB: no literal incidentKey assertion here. Key stability is pinned by
  // ops-detect's "incidentKey is stable across cycles" and the ops-sabotage
  // harness — which REWRITES lib/ops/detect.ts on disk mid-suite, so any
  // late-loading importer asserting a literal key races with that window.
  assert.equal(fired[0].subject, "message_receipts");
  assert.equal(fired[0].severity, 2);
  assert.equal(fired[0].kind, "operational");
  assert.equal(fired[0].pages, false, "tab-only — the fix runs at human pace, not pager pace");
  assert.equal(fired[0].facts.window_hours, RECEIPTS_FLOWING_WINDOW_HOURS);
  assert.match(fired[0].note, /nineteen days/, "the note carries the incident class this detector exists for");

  assert.deepEqual(detectReceiptsFlowing({ sends: 3, receipts: 1 }, now), [], "one receipt in the window = the chain is alive");
  assert.deepEqual(detectReceiptsFlowing({ sends: 0, receipts: 0 }, now), [], "no sends — an empty ledger is correct, not an incident");
});

/* ── the /comms disclosure — the unmeasured window is disclosed, not reconstructed ── */

const disclosureTables = (outreach: Record<string, unknown>[]) => ({
  outreach_log: outreach,
  messages: [], message_receipts: [], companies: [], contacts: [],
});

test("X52.1: /comms discloses the pre-fix window when the data carries unmeasured sends; silent when it does not", async () => {
  const prefix = { id: "o-old", counterparty_id: null, contact_id: null, imo: null, status: "sent", wave: 1, created_at: "2026-08-10T09:00:00.000Z", approved_at: null, sent_at: "2026-08-10T11:00:00.000Z", cooldown_until: null, meta: {} };
  const model = await assembleComms(fakeDb(disclosureTables([prefix])).client as never, "2026-08-23T12:00:00.000Z");
  assert.ok(model.receipts_disclosure, "sends before the fix have no receipts and never will — say so");
  assert.match(model.receipts_disclosure!, /X52\.1/);
  assert.match(model.receipts_disclosure!, /not evidence of no read/, "the honesty rule rides the disclosure (X25.5)");

  const postfix = { ...prefix, id: "o-new", created_at: "2026-08-23T09:00:00.000Z", sent_at: "2026-08-23T11:00:00.000Z" };
  const clean = await assembleComms(fakeDb(disclosureTables([postfix])).client as never, "2026-08-23T12:00:00.000Z");
  assert.equal(clean.receipts_disclosure, null, "post-fix sends are measured — no disclosure owed");

  const none = await assembleComms(fakeDb(disclosureTables([])).client as never, "2026-08-23T12:00:00.000Z");
  assert.equal(none.receipts_disclosure, null);
  assert.equal(RECEIPTS_MEASURED_FROM, "2026-08-23T00:00:00.000Z", "the fix date is the boundary, pinned");
});
