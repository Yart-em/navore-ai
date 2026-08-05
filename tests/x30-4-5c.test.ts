/**
 * X30.4.5c — the LIVE messaging webhook is FLAT (copilot repro 2026-08-05,
 * 84/84 live rows sender-null): `message` is the TEXT STRING, `sender` a
 * top-level OBJECT {attendee_id, attendee_provider_id, attendee_name}, and
 * message_id/chat_id/is_sender/timestamp/account_type all top-level. Plus:
 * the ingest dedup pre-check (a known event's raw is already in R2 — never
 * re-upload covered ground).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeUnipileEvent } from "../lib/unipile";
import { extractText } from "../lib/pipeline/extract";
import { ingestEvent } from "../lib/ingest/store";

/** The flat live delivery, per the copilot repro. */
const flatWa = (over: Record<string, unknown> = {}) => ({
  event: "message_received",
  account_id: "acc-wa",
  account_type: "whatsapp",
  message_id: "wamid-flat-1",
  chat_id: "chat-flat-1",
  is_sender: 0,
  timestamp: 1754300000,
  sender: { attendee_id: "att-1", attendee_provider_id: "102383514325083@lid", attendee_name: "Mehmet" },
  message: "2. SB LHS 10K ULSD fixed, pls ofr",
  ...over,
});

test("X30.4.5c: the flat webhook yields sender, direction, thread, id, timestamp — nothing undefined", () => {
  const n = normalizeUnipileEvent(flatWa());
  assert.equal(n.providerEventId, "wamid-flat-1");
  assert.equal(n.providerAccountId, "acc-wa");
  assert.equal(n.channel, "whatsapp", "account_type is the flat body's channel hint");
  assert.equal(n.direction, "inbound");
  assert.equal(n.threadRef, "chat-flat-1");
  assert.equal(n.sender, "102383514325083@lid", "sender.attendee_provider_id is the channel key — the 84/84 null is closed");
  assert.equal(n.receivedAt, new Date(1754300000 * 1000).toISOString());
});

test("X30.4.5c: flat own-send is outbound (numeric is_sender top-level); flat lid resolves via top-level attendees", () => {
  const own = normalizeUnipileEvent(flatWa({
    is_sender: 1,
    sender: { attendee_id: "att-0", attendee_provider_id: "905551112233" },
  }));
  assert.equal(own.direction, "outbound");
  assert.equal(own.sender, "905551112233");

  const resolved = normalizeUnipileEvent(flatWa({
    attendees: [{ id: "att-1", provider_id: "102383514325083@lid", specifics: { lid: "102383514325083@lid", phone_number: "+905326165563" } }],
  }));
  assert.equal(resolved.sender, "+905326165563", "the lid upgrade path works on the flat shape too");
});

test("X30.4.5c: an id-less object message + top-level message_id reads the EVENT as the container", () => {
  const n = normalizeUnipileEvent({
    event: "message_received", account_id: "acc-wa", account_type: "whatsapp",
    message_id: "wamid-flat-2", chat_id: "chat-2", is_sender: 0, timestamp: 1754300000,
    sender: { attendee_provider_id: "905326165563" },
    message: { text: "this shape carries no id of its own" },
  });
  assert.equal(n.providerEventId, "wamid-flat-2");
  assert.equal(n.threadRef, "chat-2");
  assert.equal(n.sender, "905326165563");
});

test("X30.4.5c: nested API items are untouched — the backfill shape still parses as before", () => {
  const n = normalizeUnipileEvent({
    type: "whatsapp_message_new", channel: "whatsapp", account_id: "acc-wa",
    message: { id: "wamid-api-1", chat_id: "chat-api", sender_id: "905326165563", is_sender: 0, timestamp: 1754300000, text: "hi" },
  });
  assert.equal(n.providerEventId, "wamid-api-1");
  assert.equal(n.sender, "905326165563");
  assert.equal(n.channel, "whatsapp");
});

test("X30.4.5c: extractText reads the flat text — never the JSON envelope", () => {
  assert.equal(extractText(flatWa()), "2. SB LHS 10K ULSD fixed, pls ofr");
  assert.equal(extractText(flatWa({ subject: "cargo", message: "body" })), "cargo\n\nbody");
  // nested regression
  assert.equal(
    extractText({ type: "mail_received", message: { id: "m", subject: "s", body_plain: "b" } }),
    "s\n\nb",
  );
});

// ── the dedup pre-check ──

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; matched?: unknown[] };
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
        const err = insertError(p); // checked ONCE, at insert-time
        (rec as Op & { insertError?: unknown }).insertError = err;
        if (!err) rows.push(p as never);
        return chain();
      };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); }; // matched at await-time
      b.then = (ok: (v: unknown) => unknown) => {
        if (rec.op === "insert") return Promise.resolve({ data: null, error: (rec as Op & { insertError?: unknown }).insertError ?? null }).then(ok);
        if (rec.op === "update") {
          const matched = filtered();
          rec.matched = matched.map((r) => ({ ...r }));
          for (const r of matched) Object.assign(r, rec.payload as Record<string, unknown>);
          return Promise.resolve({ data: rec.matched, error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, ops };
}

function ingestHarness(priorEvents: Record<string, unknown>[]) {
  const db = fakeDb({
    channel_accounts: [{ tenant_id: "t-1", provider: "unipile", provider_account_id: "acc-wa", status: "active", channel: "whatsapp", identity: { emails: [], handles: [] } }],
    ingested_events: priorEvents,
    contact_suppression: [],
    messages: [],
    unassigned_events: [],
  }, { uniqueOn: { ingested_events: "provider_event_id" } });
  const puts: unknown[] = [];
  const deps = {
    db: db.client as never,
    putRaw: () => { puts.push(1); return Promise.resolve("r2://bucket/raw/t-1/whatsapp/2026-08/ev.json"); },
  };
  const event = normalizeUnipileEvent(flatWa());
  return { db, puts, deps, event };
}

test("X30.4.5c ingest: a KNOWN event is a duplicate with ZERO rereads of R2 — the raw is already stored", async () => {
  const h = ingestHarness([{ id: 9, provider: "unipile", provider_event_id: "wamid-flat-1", message_id: "m-1", claimed_at: null }]);
  const out = await ingestEvent(h.event, { deps: h.deps });
  assert.equal(out.status, "duplicate");
  assert.equal(h.puts.length, 0, "the PUT is skipped — covered ground is never re-uploaded");
  assert.equal(h.db.ops.filter((o) => o.op === "insert").length, 0, "no dedup row attempted either");
});

test("X30.4.5c ingest: a fresh claim in flight is a duplicate too; a stale claim falls through and reclaims", async () => {
  const fresh = ingestHarness([{ id: 9, provider: "unipile", provider_event_id: "wamid-flat-1", message_id: null, claimed_at: new Date().toISOString() }]);
  assert.equal((await ingestEvent(fresh.event, { deps: fresh.deps })).status, "duplicate");
  assert.equal(fresh.puts.length, 0);

  const stale = ingestHarness([{ id: 9, provider: "unipile", provider_event_id: "wamid-flat-1", message_id: null, claimed_at: new Date(Date.now() - 7200_000).toISOString() }]);
  const out = await ingestEvent(stale.event, { deps: stale.deps });
  assert.equal(out.status, "ingested", "the stale claim is reclaimed and processed — the pre-check never eats work");
  assert.equal(stale.puts.length, 1, "the fall-through PUT is idempotent (same key)");
});

test("X30.4.5c ingest: a NEW event still stores verbatim FIRST, then dedups, then lands — doctrine unchanged", async () => {
  const h = ingestHarness([]);
  const out = await ingestEvent(h.event, { deps: h.deps });
  assert.equal(out.status, "ingested");
  assert.equal(h.puts.length, 1, "new events pay the upload exactly once");
  const msgInsert = h.db.ops.find((o) => o.table === "messages" && o.op === "insert")!;
  const payload = msgInsert.payload as Record<string, unknown>;
  assert.equal(payload.sender, "102383514325083@lid", "the flat sender rides the row now");
  assert.equal(payload.channel, "whatsapp");
  assert.equal(payload.raw_ref, "r2://bucket/raw/t-1/whatsapp/2026-08/ev.json");
});
