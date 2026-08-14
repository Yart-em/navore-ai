/**
 * X48.2 — signature-mine can now be AIMED and can FINISH. The pins:
 *  1. aim: sender_domains (SQL-side sender suffix match) and message_ids
 *     restrict the queue; the default ordering is created_at DESC (fresh
 *     signatures are current people);
 *  2. throughput: signature blocks extract BATCHED — one schema-forced call
 *     per ≤10 blocks, per-item {index, person|null}; a failed batch
 *     binary-splits to the singly path and a dropped index retries singly —
 *     no message is ever silently lost;
 *  3. the board-pick trigger: a shortlist company with no named human
 *     (company-known, or role-mailbox-only direct) fires a TARGETED mine for
 *     its domains — bounded, deduped, the fire injected;
 *  4. honesty: deadline_hit whenever the loop exits on time; queue_empty
 *     only when the (aimed) queue actually drained — never both true;
 *  5. self-chain: the next hop fires when the queue remains, carrying the
 *     same aim; never when drained, never for a zero-work run, never past
 *     the depth wall.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  mineSignatures,
  extractSignatureBatch,
  signatureMineChainBody,
  SIGNATURE_MINE_MAX_CHAIN_DEPTH,
} from "../lib/contacts/signature-mining";
import {
  laneForCandidate,
  fireSignatureMineAims,
  SIGNATURE_MINE_AIM_LIMIT,
  SIGNATURE_MINE_AIM_MAX_COMPANIES,
  type LaneInfo,
} from "../lib/engine/matching/lanes";

const laneRunSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");
const signatureMineRouteSrc = readFileSync(new URL("../app/api/workers/signature-mine/route.ts", import.meta.url), "utf8");

/* ── a stateful fake db that APPLIES the aim: the or/ilike sender suffix,
 *  the in-list, the ordering and the limit are honoured, so an aimed run's
 *  selectivity is asserted for real, not from the query log alone ── */

type Row = Record<string, unknown>;
type Op = {
  op: string; table: string; payload?: unknown; filters: unknown[][];
  orderBy?: { col: string; ascending: boolean } | null;
};

function matchIlike(v: unknown, pattern: string): boolean {
  const s = String(v ?? "").toLowerCase();
  const p = pattern.toLowerCase();
  const anchoredStart = !p.startsWith("%");
  const anchoredEnd = !p.endsWith("%");
  const core = p.replace(/^%+|%+$/g, "");
  if (anchoredStart && anchoredEnd) return s === core;
  if (anchoredStart) return s.startsWith(core);
  if (anchoredEnd) return s.endsWith(core);
  return s.includes(core);
}

function fakeDb(tables: Record<string, Row[]>) {
  const ops: Op[] = [];
  let generated = 0;
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const rec: Op = { op: "select", table, filters: [], orderBy: null };
      ops.push(rec);
      let write: "insert" | "update" | "delete" | null = null;
      let limitN: number | null = null;
      const filtered = () =>
        rows.filter((r) => rec.filters.every((f) => {
          const [m, col, x, y] = f as [string, string, unknown, unknown];
          if (m === "eq") return String(r[col]) === String(x);
          if (m === "neq") return String(r[col]) !== String(x);
          if (m === "is") return x === null ? r[col] == null : String(r[col]) === String(x);
          if (m === "not") return x === "is" && y === null ? r[col] != null : true;
          if (m === "in") return Array.isArray(x) ? x.map(String).includes(String(r[col])) : true;
          if (m === "ilike") return matchIlike(r[col], String(x));
          if (m === "or") {
            // the expression rides the SECOND slot: "sender.ilike.%@a.com,sender.ilike.%@b.com"
            return String(col).split(",").some((term) => {
              const [c, op, ...rest] = term.split(".");
              if (op !== "ilike") return true;
              return matchIlike(r[c], rest.join("."));
            });
          }
          return true;
        }));
      const exec = (): Row[] => {
        if (write === "insert") {
          const p = rec.payload as Row;
          if (p.id === undefined) p.id = `${table}_${++generated}`;
          rows.push(p);
          return [p];
        }
        if (write === "update") {
          const matched = filtered();
          for (const r of matched) Object.assign(r, rec.payload as Row);
          return matched;
        }
        if (write === "delete") {
          const matched = filtered();
          for (const r of matched) rows.splice(rows.indexOf(r), 1);
          return matched;
        }
        let out = filtered();
        if (rec.orderBy) {
          const { col, ascending } = rec.orderBy;
          out = [...out].sort((a, b) => {
            const av = String(a[col] ?? ""), bv = String(b[col] ?? "");
            return (av < bv ? -1 : av > bv ? 1 : 0) * (ascending ? 1 : -1);
          });
        }
        if (limitN != null) out = out.slice(0, limitN);
        return out;
      };
      const b: Record<string, unknown> = {};
      for (const m of ["eq", "neq", "is", "in", "not", "or", "gt", "gte", "lt", "lte", "ilike"]) {
        b[m] = (...args: unknown[]) => { rec.filters.push([m, ...args]); return b; };
      }
      b.select = () => b;
      b.order = (col: string, o?: { ascending?: boolean }) => { rec.orderBy = { col, ascending: o?.ascending !== false }; return b; };
      b.limit = (n: number) => { limitN = n; return b; };
      b.insert = (p: unknown) => { rec.op = "insert"; write = "insert"; rec.payload = p; return b; };
      b.update = (p: unknown) => { rec.op = "update"; write = "update"; rec.payload = p; return b; };
      b.delete = () => { rec.op = "delete"; write = "delete"; return b; };
      b.maybeSingle = () => Promise.resolve({ data: exec()[0] ?? null, error: null });
      b.single = () => Promise.resolve({ data: exec()[0] ?? null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: exec(), error: null }).then(ok);
      return b;
    },
  };
  return { client, ops };
}

const rawOf = (raw: unknown) => (async () => raw) as never;

function baseTables(messages: Row[]) {
  return {
    channel_accounts: [{ tenant_id: "t-1", status: "active", identity: { emails: ["broker@navore-desk.com"], handles: [] as string[] } }],
    companies: [{ id: "co-gmz", tenant_id: "t-1", name: "GMZ Ship Management", domain: "gmzhellas.com", country: "GR" }],
    contacts: [] as Row[],
    messages,
    signature_mine_runs: [] as Row[],
  };
}

function msgRow(id: string, sender: string, createdAt: string): Row {
  return {
    id, tenant_id: "t-1", direction: "inbound",
    sender, raw_ref: `r2://raw/${id}.json`,
    contact_id: null, mined_at: "2026-08-10T09:00:00Z", mine_signature_at: null, created_at: createdAt,
  };
}

function bodyFor(name: string, email: string): unknown {
  return {
    message: {
      subject: "OPEN TONNAGE",
      body_plain: ["MV ALPHA OPEN PIRAEUS", "", "Best Regards,", `Name: ${name}`, "Chartering Dept", email].join("\n"),
    },
  };
}

/** A chat seam that speaks BOTH protocols, echoing the person out of the
 *  block so per-item results can be traced back to their message. Counts
 *  batch vs singly calls. */
function echoChat(opts?: { failBatch?: boolean; dropIndex?: number; onCall?: () => void }) {
  const counts = { batch: 0, singly: 0 };
  const personFromBlock = (block: string) => ({
    name: block.match(/Name: ([^\n]+)/)?.[1] ?? null,
    title: null,
    direct_phone: null,
    mobile: null,
    whatsapp_stated: null,
    personal_email: block.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0] ?? null,
  });
  const chat = (async (o: { user: string; jsonSchema?: { name?: string } }) => {
    opts?.onCall?.();
    let parsed: unknown = null;
    try { parsed = JSON.parse(o.user); } catch { /* the singly protocol's user is the raw block, not JSON */ }
    if (Array.isArray(parsed)) {
      // the batch protocol: [{index, block}] → {items: [{index, person}]}
      counts.batch++;
      if (opts?.failBatch) throw new Error("batch boom");
      return {
        data: {
          items: (parsed as { index: number; block: string }[])
            .filter((item) => item.index !== opts?.dropIndex)
            .map((item) => ({ index: item.index, person: personFromBlock(item.block) })),
        },
        modelId: "test-model", provider: null, usage: null,
      };
    }
    // the singly protocol: the block itself
    counts.singly++;
    return { data: { people: [personFromBlock(o.user)] }, modelId: "test-model", provider: null, usage: null };
  }) as never;
  return { chat, counts };
}

const neverBoth = (s: { queue_empty: boolean; deadline_hit: boolean }) =>
  assert.ok(!(s.queue_empty && s.deadline_hit), "queue_empty and deadline_hit are never both true");

/* ── 1. aim it ── */

test("an aimed run with sender_domains claims ONLY that domain's messages, NEWEST first — non-matching untouched", async () => {
  const tables = baseTables([
    msgRow("msg-old", "chartering@gmzhellas.com", "2026-08-01T09:00:00Z"),
    msgRow("msg-tns", "ops@tns-shipping.com", "2026-08-12T09:00:00Z"),
    msgRow("msg-new", "chartering@gmzhellas.com", "2026-08-10T09:00:00Z"),
  ]);
  const db = fakeDb(tables);
  const raws: Record<string, unknown> = {
    "r2://raw/msg-old.json": bodyFor("Old Hand", "old.hand@gmzhellas.com"),
    "r2://raw/msg-new.json": bodyFor("New Human", "new.human@gmzhellas.com"),
    "r2://raw/msg-tns.json": bodyFor("Tns Person", "someone@tns-shipping.com"),
  };
  const getRaw = (async (ref: string) => raws[ref]) as never;
  const { chat, counts } = echoChat();

  const s = await mineSignatures(db.client as never, {
    chat, getRaw, senderDomains: ["GMZHellas.com"], // case/noise-proofed by the cleaner
  });

  assert.equal(s.processed, 2, "only the aimed domain's messages processed");
  assert.equal(s.contacts_written, 2);
  assert.equal(counts.batch, 1, "the two blocks went through ONE batch call");
  assert.equal(counts.singly, 0);
  neverBoth(s);
  assert.equal(s.deadline_hit, false);
  assert.equal(s.queue_empty, true, "the AIMED queue drained");

  // the aim rode the SQL: an or-filter with the sender suffix, created_at DESC
  const scan = db.ops.find((o) => o.table === "messages" && o.op === "select");
  assert.ok(scan!.filters.some((f) => f[0] === "or" && String(f[1]).includes("sender.ilike.%@gmzhellas.com")), "SQL-side sender suffix match");
  assert.deepEqual(scan!.orderBy, { col: "created_at", ascending: false }, "newest first — fresh signatures are current people");

  // the untouched non-matching message: no claim row, no marker
  const tns = tables.messages.find((m) => m.id === "msg-tns")!;
  assert.equal(tns.mine_signature_at, null, "non-matching message untouched");
  assert.ok(!tables.signature_mine_runs.some((r) => r.message_id === "msg-tns"), "never claimed");

  // claim order IS the page order: the newer of the aimed messages first
  const claims = db.ops.filter((o) => o.table === "signature_mine_runs" && o.op === "insert").map((o) => (o.payload as Row).message_id);
  assert.deepEqual(claims, ["msg-new", "msg-old"], "newest first");

  // per-item results mapped back to the right messages
  const inserts = db.ops.filter((o) => o.table === "contacts" && o.op === "insert").map((o) => o.payload as {
    name: string; confirmation_evidence: { message_id: string };
  });
  const byMessage = new Map(inserts.map((p) => [p.confirmation_evidence.message_id, p.name]));
  assert.equal(byMessage.get("msg-new"), "New Human");
  assert.equal(byMessage.get("msg-old"), "Old Hand");
});

test("an aim by message_ids processes exactly those — nothing else is claimed", async () => {
  const tables = baseTables([
    msgRow("msg-a", "a@gmzhellas.com", "2026-08-01T09:00:00Z"),
    msgRow("msg-b", "b@gmzhellas.com", "2026-08-02T09:00:00Z"),
    msgRow("msg-c", "c@gmzhellas.com", "2026-08-03T09:00:00Z"),
  ]);
  const db = fakeDb(tables);
  const getRaw = (async (ref: string) => {
    const id = ref.match(/msg-[abc]/)![0];
    return bodyFor(`Person ${id}`, `${id}@gmzhellas.com`);
  }) as never;
  const { chat } = echoChat();

  const s = await mineSignatures(db.client as never, { chat, getRaw, messageIds: ["msg-c", "msg-a"] });
  assert.equal(s.processed, 2);
  neverBoth(s);

  const scan = db.ops.find((o) => o.table === "messages" && o.op === "select");
  assert.ok(scan!.filters.some((f) => f[0] === "in" && f[1] === "id"), "the id list rode the SQL in-filter");

  const b = tables.messages.find((m) => m.id === "msg-b")!;
  assert.equal(b.mine_signature_at, null, "the un-aimed message stays pending");
  assert.ok(!tables.signature_mine_runs.some((r) => r.message_id === "msg-b"));
  assert.ok(tables.messages.find((m) => m.id === "msg-a")!.mine_signature_at, "aimed: processed");
  assert.ok(tables.messages.find((m) => m.id === "msg-c")!.mine_signature_at, "aimed: processed");
});

/* ── 2. honesty: deadline_hit vs queue_empty ── */

test("deadline_hit is true when the deadline stops the loop — and never together with queue_empty", async () => {
  // (a) the deadline is already spent before the first page (deadlineMs 0 →
  // the very first loop check exits on time)
  const tables = baseTables([msgRow("msg-1", "a@gmzhellas.com", "2026-08-01T09:00:00Z")]);
  const db = fakeDb(tables);
  const { chat } = echoChat();
  const s2 = await mineSignatures(db.client as never, { chat, getRaw: rawOf(bodyFor("A", "a@gmzhellas.com")), deadlineMs: 0 });
  assert.equal(s2.deadline_hit, true, "the loop exited on time, and says so");
  assert.equal(s2.queue_empty, false, "a deadline-killed run is NOT a drained queue");
  assert.equal(s2.processed, 0);
  neverBoth(s2);

  // (b) mid-loop: the first page processes, the clock jumps past the
  // deadline, the second page never starts — processed work AND deadline_hit
  const tables2 = baseTables([
    msgRow("msg-1", "a@gmzhellas.com", "2026-08-01T09:00:00Z"),
    msgRow("msg-2", "b@gmzhellas.com", "2026-08-02T09:00:00Z"),
  ]);
  const db2 = fakeDb(tables2);
  const realNow = Date.now;
  let now = 1_000_000_000;
  Date.now = () => now;
  try {
    const slowChat = echoChat({ onCall: () => { now += 600_000; } }); // each call costs 10 min of clock
    const s3 = await mineSignatures(db2.client as never, {
      chat: slowChat.chat,
      getRaw: (async (ref: string) => bodyFor(ref, `${ref}@gmzhellas.com`)) as never,
      deadlineMs: 240_000,
    });
    assert.equal(s3.processed, 2, "the first page completed");
    assert.equal(s3.deadline_hit, true, "the loop exited on time after the page");
    assert.equal(s3.queue_empty, false);
    neverBoth(s3);
  } finally {
    Date.now = realNow;
  }

  // (c) a drained queue: queue_empty true, deadline_hit false
  const tables3 = baseTables([]);
  const db3 = fakeDb(tables3);
  const s4 = await mineSignatures(db3.client as never, { chat, getRaw: rawOf(null) });
  assert.equal(s4.queue_empty, true);
  assert.equal(s4.deadline_hit, false);
  neverBoth(s4);
});

/* ── 3. the batched extraction ── */

test("ONE chatJson call serves 10 signature blocks; per-item results map back to the right messages", async () => {
  const messages = Array.from({ length: 10 }, (_, k) =>
    msgRow(`msg-${k}`, `ops@co-${k}.com`, `2026-08-0${k}T09:00:00Z`));
  const tables = {
    channel_accounts: [{ tenant_id: "t-1", status: "active", identity: { emails: [], handles: [] as string[] } }],
    companies: [] as Row[], // unknown sender domains → find-or-create per domain
    contacts: [] as Row[],
    messages,
    signature_mine_runs: [] as Row[],
  };
  const db = fakeDb(tables);
  const getRaw = (async (ref: string) => {
    const k = ref.match(/msg-(\d)/)![1];
    return bodyFor(`Signer ${k}`, `signer-${k}@co-${k}.com`);
  }) as never;

  let seenSchema: string | undefined;
  const { chat, counts } = echoChat();
  const wrappedChat = (async (o: { user: string; jsonSchema?: { name?: string } }) => {
    let isBatch = false;
    try { isBatch = Array.isArray(JSON.parse(o.user)); } catch { /* singly */ }
    if (isBatch) seenSchema = o.jsonSchema?.name;
    return (chat as unknown as (x: unknown) => Promise<unknown>)(o);
  }) as never;

  const s = await mineSignatures(db.client as never, { chat: wrappedChat, getRaw });
  assert.equal(s.processed, 10);
  assert.equal(counts.batch, 1, "ten blocks, ONE extraction call");
  assert.equal(counts.singly, 0, "no singly fallback on a healthy batch");
  assert.equal(s.model_calls, 1);
  assert.equal(s.contacts_written, 10);
  assert.equal(seenSchema, "signature_batch", "schema-forced, zero-tool, per-item {index, person}");

  const inserts = db.ops.filter((o) => o.table === "contacts" && o.op === "insert").map((o) => o.payload as {
    name: string; confirmation_evidence: { message_id: string };
  });
  assert.equal(inserts.length, 10);
  const byMessage = new Map(inserts.map((p) => [p.confirmation_evidence.message_id, p.name]));
  for (let k = 0; k < 10; k++) {
    assert.equal(byMessage.get(`msg-${k}`), `Signer ${k}`, `message ${k} got ITS signer, not a batchmate's`);
  }
  neverBoth(s);
});

test("a failed batch binary-splits to the singly path — every message still processed, none silently lost", async () => {
  const messages = Array.from({ length: 10 }, (_, k) =>
    msgRow(`msg-${k}`, `ops@co-${k}.com`, `2026-08-0${k}T09:00:00Z`));
  const tables = {
    channel_accounts: [{ tenant_id: "t-1", status: "active", identity: { emails: [], handles: [] as string[] } }],
    companies: [] as Row[],
    contacts: [] as Row[],
    messages,
    signature_mine_runs: [] as Row[],
  };
  const db = fakeDb(tables);
  const getRaw = (async (ref: string) => {
    const k = ref.match(/msg-(\d)/)![1];
    return bodyFor(`Signer ${k}`, `signer-${k}@co-${k}.com`);
  }) as never;
  const { chat, counts } = echoChat({ failBatch: true });

  const s = await mineSignatures(db.client as never, { chat, getRaw });
  assert.ok(counts.batch > 1, "the batch was attempted, then split");
  assert.equal(counts.singly, 10, "every block fell back to the singly path");
  assert.equal(s.processed, 10, "NO message dropped");
  assert.equal(s.contacts_written, 10);
  assert.ok(s.errors.some((e) => /batch of \d+ failed, split to isolate/.test(e)), "the split is named, loudly");
  assert.ok(tables.messages.every((m) => m.mine_signature_at), "every message marked");
  assert.ok(tables.signature_mine_runs.every((r) => r.completed_at), "every claim completed");
});

test("a dropped index is not a silent empty: the missing item retries singly", async () => {
  const messages = Array.from({ length: 10 }, (_, k) =>
    msgRow(`msg-${k}`, `ops@co-${k}.com`, `2026-08-0${k}T09:00:00Z`));
  const tables = {
    channel_accounts: [{ tenant_id: "t-1", status: "active", identity: { emails: [], handles: [] as string[] } }],
    companies: [] as Row[],
    contacts: [] as Row[],
    messages,
    signature_mine_runs: [] as Row[],
  };
  const db = fakeDb(tables);
  const getRaw = (async (ref: string) => {
    const k = ref.match(/msg-(\d)/)![1];
    return bodyFor(`Signer ${k}`, `signer-${k}@co-${k}.com`);
  }) as never;
  // the batch answers 9 of 10 indices — the dropped one must come back singly
  const { chat, counts } = echoChat({ dropIndex: 3 });

  const s = await mineSignatures(db.client as never, { chat, getRaw });
  assert.equal(counts.batch, 1);
  assert.equal(counts.singly, 1, "exactly the dropped index retried singly");
  assert.equal(s.processed, 10, "the dropped item was NOT silently lost");
  assert.equal(s.contacts_written, 10);
  const inserts = db.ops.filter((o) => o.table === "contacts" && o.op === "insert").map((o) => o.payload as {
    name: string; confirmation_evidence: { message_id: string };
  });
  const byMessage = new Map(inserts.map((p) => [p.confirmation_evidence.message_id, p.name]));
  // the page is newest-first (msg-9 … msg-0): batch index 3 is msg-6
  assert.equal(byMessage.get("msg-6"), "Signer 6", "the dropped index's message still got its signer");
});

test("extractSignatureBatch aligns results to input order; out-of-range and duplicate indices are ignored", async () => {
  const chat = (async () => ({
    data: {
      items: [
        { index: 1, person: { name: "Second", personal_email: "b@x.com" } },
        { index: 0, person: null },
        { index: 7, person: { name: "OutOfRange" } },
        { index: 1, person: { name: "Dupe" } },
      ],
    },
    modelId: "test-model", provider: null, usage: null,
  })) as never;
  const { people } = await extractSignatureBatch(["block-a", "block-b"], { chat });
  assert.equal(people.length, 2);
  assert.equal(people[0], null, "index 0 honestly empty");
  assert.equal(people[1]?.name, "Second", "first answer for an index wins");
});

/* ── 4. the board-pick trigger ── */

test("the pick: a direct lane with ONLY name-less (role/anonymous) contacts carries named_human=false; a named contact clears it", async () => {
  // role-mailbox-only: sendable, but no human named
  let tables: Record<string, Row[]> = {
    vessel_contacts: [{ tenant_id: "t-1", imo: 111, contact_id: "c-role", company_id: "co-gmz", access_kind: "direct_owner", sign: 1 }],
    contacts: [{ id: "c-role", name: null, channel_ids: { email: [{ v: "chartering@gmzhellas.com" }], wa: [] } }],
    vessel_ownership: [] as Row[],
  };
  let db = fakeDb(tables);
  let lane = await laneForCandidate(db.client as never, "t-1", { imo: 111, name: "ROLE-ONLY" });
  assert.equal(lane.status, "direct");
  assert.equal(lane.named_human, false, "a role mailbox is sendable but is NOT a named human");

  tables = {
    vessel_contacts: [{ tenant_id: "t-1", imo: 112, contact_id: "c-named", company_id: "co-gmz", access_kind: "direct_owner", sign: 1 }],
    contacts: [{ id: "c-named", name: "Alex Sapoutzidakis", channel_ids: { email: [{ v: "a@gmzhellas.com" }], wa: [] } }],
    vessel_ownership: [] as Row[],
  };
  db = fakeDb(tables);
  lane = await laneForCandidate(db.client as never, "t-1", { imo: 112, name: "NAMED" });
  assert.equal(lane.status, "direct");
  assert.equal(lane.named_human, true);

  // company-known: nobody sendable at all
  tables = {
    vessel_contacts: [{ tenant_id: "t-1", imo: 113, contact_id: null, company_id: "co-gmz", access_kind: "via_broker", sign: 1 }],
    contacts: [] as Row[],
    vessel_ownership: [] as Row[],
  };
  db = fakeDb(tables);
  lane = await laneForCandidate(db.client as never, "t-1", { imo: 113, name: "LIMNOS" });
  assert.equal(lane.status, "company-known");
  assert.equal(lane.named_human, false);
});

test("the trigger: human-less shortlist companies fire a TARGETED mine with their domains — deduped, capped, domain-less skipped", async () => {
  const companies = [
    { id: "co-gmz", tenant_id: "t-1", domain: "gmzhellas.com" },
    { id: "co-tns", tenant_id: "t-1", domain: "tns-shipping.com" },
    { id: "co-nod", tenant_id: "t-1", domain: null },
    { id: "co-ok", tenant_id: "t-1", domain: "ok-steamship.com" },
  ];
  const db = fakeDb({ companies });
  const lanes: LaneInfo[] = [
    { status: "company-known", contact_ids: [], company_ids: ["co-gmz"], named_human: false },
    { status: "direct", contact_ids: ["c-role"], company_ids: ["co-tns"], named_human: false }, // role-mailbox-only
    { status: "direct", contact_ids: ["c-ok"], company_ids: ["co-ok"], named_human: true }, // a named human — no fire
    { status: "company-known", contact_ids: [], company_ids: ["co-gmz"], named_human: false }, // a second candidate, same company — deduped
    { status: "company-known", contact_ids: [], company_ids: ["co-nod"], named_human: false }, // no domain — cannot be aimed
    { status: "owner-fleet", contact_ids: ["c-piv"], company_ids: ["co-piv"] }, // pivot — not the pick's business
  ];
  const fired: { company_id: string; domains: string[] }[] = [];
  const { fired: out } = await fireSignatureMineAims(db.client as never, "t-1", lanes, async (aim) => { fired.push(aim); });
  assert.deepEqual(fired, [
    { company_id: "co-gmz", domains: ["gmzhellas.com"] },
    { company_id: "co-tns", domains: ["tns-shipping.com"] },
  ], "exactly the human-less, domain-carrying companies — deduped");
  assert.equal(out.length, 2);

  // the cap: more human-less companies than the per-board bound
  const manyCompanies = Array.from({ length: SIGNATURE_MINE_AIM_MAX_COMPANIES + 4 }, (_, k) => ({
    id: `co-${k}`, tenant_id: "t-1", domain: `co-${k}.com`,
  }));
  const db2 = fakeDb({ companies: manyCompanies });
  const manyLanes: LaneInfo[] = manyCompanies.map((c) => ({
    status: "company-known", contact_ids: [], company_ids: [c.id], named_human: false,
  }));
  const firedMany: unknown[] = [];
  await fireSignatureMineAims(db2.client as never, "t-1", manyLanes, async (aim) => { firedMany.push(aim); });
  assert.equal(firedMany.length, SIGNATURE_MINE_AIM_MAX_COMPANIES, "bounded per board composition — the board never blocks on more");
});

test("the trigger is wired: the lane fires /api/workers/signature-mine with sender_domains and the small aim limit", () => {
  assert.ok(laneRunSrc.includes("attachLanes(db, tenant_id, lane.candidates)"), "the pick still runs");
  assert.ok(laneRunSrc.includes("fireSignatureMineAims(db, tenant_id, firePairs.map((x) => x.lane)"), "the pick's human-less companies fire from the board's lanes — firePairs is the in-memory laneInfos on a single-window run and the WHOLE composed board (read back) on a sliced one (golden-QA loop 4)");
  assert.ok(
    laneRunSrc.includes('fireWorker(origin, secret, "/api/workers/signature-mine"'),
    "the fire goes through the X42.35(c) cascade pattern",
  );
  assert.ok(laneRunSrc.includes("sender_domains: aim.domains"), "the aim is the company's domains");
  assert.ok(laneRunSrc.includes("limit: SIGNATURE_MINE_AIM_LIMIT"), `the per-fire limit is small (${SIGNATURE_MINE_AIM_LIMIT})`);
});

/* ── 5. the self-chain ── */

test("the chain decision: fires when the queue remains and work moved — never when drained, never for a zero-work run, never past the wall", () => {
  const aim = { tenantId: "t-1", limit: 500, deadlineMs: 240_000, senderDomains: ["gmzhellas.com"], messageIds: ["m1"] };
  const body = signatureMineChainBody({ queue_empty: false, processed: 120 }, aim, 0);
  assert.ok(body, "queue remains → the next hop fires");
  assert.equal(body!.chain_depth, 1);
  assert.equal(body!.tenant_id, "t-1");
  assert.deepEqual(body!.sender_domains, ["gmzhellas.com"], "the SAME aim rides the chain — an aimed run drains its own slice");
  assert.deepEqual(body!.message_ids, ["m1"]);
  assert.equal(body!.limit, 500);
  assert.equal(body!.deadline_ms, 240_000);

  assert.equal(signatureMineChainBody({ queue_empty: true, processed: 120 }, aim, 0), null, "drained → no chain");
  assert.equal(signatureMineChainBody({ queue_empty: false, processed: 0 }, aim, 0), null, "a zero-work run fires nothing (X42.35)");
  assert.equal(signatureMineChainBody({ queue_empty: false, processed: 120 }, aim, SIGNATURE_MINE_MAX_CHAIN_DEPTH), null, "the depth wall stands");
});

test("the chain is wired: the route self-fires through fireWorker with the decision body, deadline_ms clamped to maxDuration−20s", () => {
  assert.ok(signatureMineRouteSrc.includes("signatureMineChainBody(stats, aim, chainDepth)"), "the POST chains on the pure decision");
  assert.ok(signatureMineRouteSrc.includes('fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, secret, "/api/workers/signature-mine", next)'), "the hop is the cascade doctrine");
  assert.ok(signatureMineRouteSrc.includes("maxDuration * 1000 - 20_000"), "deadline_ms is clamped to maxDuration−20 s");
  assert.ok(signatureMineRouteSrc.includes("deadline_hit: s.deadline_hit"), "the honest flag rides the response");
  assert.ok(signatureMineRouteSrc.includes("queue_empty: s.queue_empty"), "queue_empty rides the response too");
});
