/**
 * X30.4.5 — the WhatsApp sender shapes (production-verified by the copilot
 * initiation run 2026-08-05): chat items carry the sender as `sender_id`
 * (often an @lid, WhatsApp's hidden identifier), direction as NUMERIC
 * `is_sender` (0|1), and the @lid → phone resolution rides the chat-attendee
 * record (`specifics.lid` → `specifics.phone_number`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isLidIdentifier, normalizeUnipileEvent, resolveLidToPhone } from "../lib/unipile";
import { runSenderBackfill } from "../lib/ingest/sender-backfill";

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? [];
      const b: Record<string, unknown> = {};
      const chain = () => b;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte", "like"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "limit", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      const filtered = () =>
        rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          if (m === "like") return String(r[col] ?? "").includes(String(v).replace(/%/g, ""));
          return true;
        }));
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.update = (p: unknown) => {
        rec.op = "update"; rec.payload = p;
        // Matching is DEFERRED to await-time: supabase-js applies the chained
        // .eq()/.in()/.is() filters when the query is SENT — a fake that
        // matches at update()-time counts every row (X28.5 cross-tenant catch).
        return chain();
      };
      b.then = (ok: (v: unknown) => unknown) => {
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

/** The raw exactly as the history backfill stored it: {type, channel, account_id, message}. */
const waRaw = (senderId: string, isSender: 0 | 1, chatId = "chat-1", attendees?: unknown) => ({
  type: "whatsapp_message_new",
  channel: "whatsapp",
  account_id: "acc-wa",
  ...(attendees ? { attendees } : {}),
  message: {
    id: "wamid-1",
    chat_id: chatId,
    sender_id: senderId,
    is_sender: isSender,
    timestamp: 1754300000,
    text: "pls ofr 10k ulsd lhs",
  },
});

const ATTENDEES = [
  { id: "att-9", provider_id: "182682289991833@lid", name: "Mehmet", specifics: { lid: "182682289991833@lid", phone_number: "+905326165563" } },
  { id: "att-1", provider_id: "905551112233", name: "Own", specifics: { phone_number: "+905551112233" } },
];

test("X30.4.5: numeric is_sender decides direction — 1 is outbound, 0 is inbound", () => {
  const out = normalizeUnipileEvent(waRaw("905551112233", 1));
  assert.equal(out.direction, "outbound", "production sends 1, the docs say boolean — `=== true` mislabels every own send");
  const inn = normalizeUnipileEvent(waRaw("905326165563", 0));
  assert.equal(inn.direction, "inbound");
  // boolean shapes still work (docs form)
  assert.equal(normalizeUnipileEvent({ type: "whatsapp_message_new", message: { id: "x", is_sender: true, sender_id: "905551112233" } }).direction, "outbound");
});

test("X30.4.5: a chat sender_id lands as the sender — a plain phone needs no resolution", () => {
  const n = normalizeUnipileEvent(waRaw("905326165563", 0));
  assert.equal(n.sender, "905326165563");
  assert.equal(n.threadRef, "chat-1");
});

test("X30.4.5: an @lid sender resolves to the phone via event-level attendees (the live webhook shape)", () => {
  const n = normalizeUnipileEvent(waRaw("182682289991833@lid", 0, "chat-1", ATTENDEES));
  assert.equal(n.sender, "+905326165563", "the book keys on the phone, never on the lid digits");
});

test("X30.4.5: message-level attendees resolve too; digit-form lid keys match", () => {
  const msgLevel = waRaw("182682289991833@lid", 0);
  (msgLevel.message as Record<string, unknown>).attendees = [
    { id: "att-9", specifics: { lid: "182682289991833", phone_number: "+905326165563" } }, // no @lid suffix — digit match
  ];
  assert.equal(normalizeUnipileEvent(msgLevel).sender, "+905326165563");
});

test("X30.4.5: an unresolvable @lid is still the sender (stamped, greppable, upgradable) — never null", () => {
  const n = normalizeUnipileEvent(waRaw("182682289991833@lid", 0));
  assert.equal(n.sender, "182682289991833@lid", "null would re-scan forever — the X30.4.1 starvation again");
  assert.ok(isLidIdentifier(n.sender!));
});

test("X30.4.5: attendees without a matching lid leave the lid in place; resolveLidToPhone is exact about phones", () => {
  const strangers = [{ id: "att-7", provider_id: "999888777666@lid", specifics: { lid: "999888777666@lid", phone_number: "+44123456789" } }];
  assert.equal(normalizeUnipileEvent(waRaw("182682289991833@lid", 0, "chat-1", strangers)).sender, "182682289991833@lid");
  assert.equal(resolveLidToPhone("182682289991833@lid", [{ id: "att-9", specifics: { lid: "182682289991833@lid" } }]), null, "no phone on the record — no resolution");
  assert.equal(resolveLidToPhone("182682289991833@lid", null), null);
  assert.equal(resolveLidToPhone("182682289991833@lid", "not-an-array"), null);
});

test("X30.4.5: a messaging-webhook object sender is unwrapped — never stamped as [object Object]", () => {
  const evt = {
    event: "message_received",
    account_id: "acc-wa",
    account_type: "whatsapp",
    chat_id: "chat-7",
    message_id: "wamid-7",
    sender: { provider_id: "905326165563", name: "Mehmet" },
    timestamp: 1754300000,
    attendees: [],
  };
  const n = normalizeUnipileEvent(evt);
  assert.equal(n.sender, "905326165563");
  assert.equal(n.threadRef, "chat-7");
  // and an @lid INSIDE the object still resolves via attendees
  const evt2 = {
    ...evt,
    sender: { provider_id: "182682289991833@lid" },
    attendees: ATTENDEES,
  };
  assert.equal(normalizeUnipileEvent(evt2).sender, "+905326165563");
});

test("X30.4.5: empty-string sender fields fall THROUGH — a blank `from` never shadows a real attendee id", () => {
  const n = normalizeUnipileEvent({
    type: "mail_received",
    account_id: "acc-m",
    message: { id: "m-e", from: "", from_attendee: { identifier: "", address: "broker@grain.co" }, date: "2026-08-01T10:00:00Z" },
  });
  assert.equal(n.sender, "broker@grain.co", 'a stamped "" passes no guard and would block re-stamping forever');
});

test("X30.4.5: mail regression — from_attendee.identifier still wins, is_sender boolean unaffected", () => {
  const mail = {
    type: "mail_received",
    account_id: "acc-m",
    message: { id: "m-1", from_attendee: { identifier: "broker@grain.co", display_name: "Broker" }, date: "2026-08-01T10:00:00Z" },
  };
  const n = normalizeUnipileEvent(mail);
  assert.equal(n.sender, "broker@grain.co");
  assert.equal(n.channel, "email");
  assert.equal(n.direction, "inbound");
});

test("X30.4.5 worker: a WhatsApp raw with an @lid sender is stamped with the RESOLVED phone (one attendees fetch per chat)", async () => {
  const db = fakeDb({
    messages: [
      { id: "m-1", tenant_id: "t-1", raw_ref: "r2/1", channel: "whatsapp", thread_ref: "chat-1", sender: null, received_at: "2026-08-01T00:00:00Z" },
      { id: "m-2", tenant_id: "t-1", raw_ref: "r2/2", channel: "whatsapp", thread_ref: "chat-1", sender: null, received_at: "2026-08-01T00:01:00Z" },
    ],
  });
  const raws: Record<string, unknown> = {
    "r2/1": waRaw("182682289991833@lid", 0),
    "r2/2": waRaw("182682289991833@lid", 0),
  };
  let fetches = 0;
  const stats = await runSenderBackfill(db.client as never, {
    getRaw: (ref) => Promise.resolve(raws[ref]),
    fetchAttendees: (chatId) => { fetches++; assert.equal(chatId, "chat-1"); return Promise.resolve(ATTENDEES); },
  });
  assert.equal(stats.mode, "null-sender");
  assert.equal(stats.scanned, 2);
  assert.equal(stats.stamped, 2);
  assert.equal(stats.lid_resolved, 2);
  assert.equal(fetches, 1, "memoized per chat — the cohort is hundreds of messages per chat");
  const msgs = db.ops.filter((o) => o.table === "messages" && o.op === "update");
  assert.ok(msgs.every((m) => (m.payload as { sender: string }).sender === "+905326165563"));
});

test("X30.4.5 worker: an unresolvable lid is stamped AS the lid — never left null to starve the scan", async () => {
  const db = fakeDb({
    messages: [{ id: "m-1", tenant_id: "t-1", raw_ref: "r2/1", channel: "whatsapp", thread_ref: "chat-1", sender: null, received_at: "2026-08-01T00:00:00Z" }],
  });
  const stats = await runSenderBackfill(db.client as never, {
    getRaw: () => Promise.resolve(waRaw("182682289991833@lid", 0)),
    fetchAttendees: () => Promise.resolve([]), // reachable but no records
  });
  assert.equal(stats.stamped, 1);
  assert.equal(stats.lid_stamped, 1);
  assert.equal(stats.lid_resolved, 0);
  const upd = db.ops.find((o) => o.table === "messages" && o.op === "update")!;
  assert.equal((upd.payload as { sender: string }).sender, "182682289991833@lid");
});

test("X30.4.5 worker resolve-lid mode: upgrades a stamped lid to the phone without touching R2", async () => {
  const db = fakeDb({
    messages: [
      { id: "m-1", tenant_id: "t-1", raw_ref: "r2/1", channel: "whatsapp", thread_ref: "chat-1", sender: "182682289991833@lid", received_at: "2026-08-01T00:00:00Z" },
      { id: "m-2", tenant_id: "t-1", raw_ref: "r2/2", channel: "whatsapp", thread_ref: "chat-2", sender: "+905551112233", received_at: "2026-08-01T00:02:00Z" },
      { id: "m-3", tenant_id: "t-1", raw_ref: null, channel: "whatsapp", thread_ref: null, sender: "555000111222@lid", received_at: "2026-08-01T00:03:00Z" },
    ],
  });
  let rawReads = 0;
  const stats = await runSenderBackfill(db.client as never, {
    resolveLid: true,
    getRaw: () => { rawReads++; return Promise.resolve({}); },
    fetchAttendees: (chatId) => Promise.resolve(chatId === "chat-1" ? ATTENDEES : []),
  });
  assert.equal(stats.mode, "resolve-lid");
  assert.equal(stats.scanned, 2, "only @lid rows are selected — phones are left alone");
  assert.equal(rawReads, 0, "the lid and thread_ref are already on the row");
  assert.equal(stats.stamped, 1, "m-1 resolved; m-3 has no thread_ref and stays");
  assert.equal(stats.lid_resolved, 1);
  const tables = db.ops.filter((o) => o.table === "messages" && o.op === "update");
  assert.equal(tables.length, 1);
  assert.equal((tables[0].payload as { sender: string }).sender, "+905326165563");
  assert.ok(stats.errors.some((e) => e.includes("no thread_ref")), "the unresolvable row says why");
});

test("X30.4.5 worker: a mail raw still stamps from from_attendee (regression through the new path)", async () => {
  const db = fakeDb({
    messages: [{ id: "m-9", tenant_id: "t-1", raw_ref: "r2/9", channel: "email", thread_ref: null, sender: null, received_at: "2026-08-01T00:00:00Z" }],
  });
  const stats = await runSenderBackfill(db.client as never, {
    getRaw: () => Promise.resolve({
      type: "mail_received", account_id: "acc-m",
      message: { id: "m-9", from_attendee: { identifier: "broker@grain.co" }, date: "2026-08-01T09:00:00Z" },
    }),
  });
  assert.equal(stats.stamped, 1);
  assert.equal(stats.lid_resolved + stats.lid_stamped, 0);
  const upd = db.ops.find((o) => o.table === "messages" && o.op === "update")!;
  assert.equal((upd.payload as { sender: string }).sender, "broker@grain.co");
});
