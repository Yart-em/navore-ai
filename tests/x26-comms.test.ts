/**
 * X26 — the /comms folder. The pure rules (receipt strip, reply detection,
 * the follow-up queue, the why-not-sent line) and the assembly EXECUTED
 * against the amendment's own acceptance shape: one counterparty, two
 * channels, tracked-vs-recorded stated per message, a queue ordered by
 * receipts alone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  receiptStrip, detectReply, followUpQueue, whyNotSent, waveStaggerOpen, channelMix,
  type CommsOutreach, type CommsMessage, type CommsReceipt,
} from "../lib/comms/followup";
import { assembleComms } from "../lib/comms/assemble";

const OUT: CommsOutreach = {
  id: "o-1", counterparty_id: "co-1", contact_id: "ct-1", imo: 9876543,
  status: "sent", wave: 1,
  created_at: "2026-07-27T09:00:00.000Z", approved_at: "2026-07-27T10:00:00.000Z",
  sent_at: "2026-07-27T11:00:00.000Z", cooldown_until: "2026-07-30T11:00:00.000Z",
  meta: { to: "ops@owner.com", via: "email", tracked: true, tracking: { opens: 3 } },
};
const NOW = "2026-07-30T12:00:00.000Z";

/* ── the receipt strip ── */

test("receiptStrip: the full chain carries times and the ×N; untracked steps are GREYED with the reason, never absent", () => {
  const receipts: CommsReceipt[] = [
    { message_id: null, outreach_id: "o-1", kind: "opened", occurred_at: "2026-07-27T15:00:00.000Z" },
    { message_id: null, outreach_id: "o-1", kind: "opened", occurred_at: "2026-07-28T09:00:00.000Z" },
    { message_id: null, outreach_id: "o-1", kind: "clicked", occurred_at: "2026-07-28T09:05:00.000Z" },
  ];
  const steps = receiptStrip(OUT, receipts, "2026-07-29T08:00:00.000Z", "email");
  const byStep = Object.fromEntries(steps.map((s) => [s.step, s]));
  assert.equal(byStep.drafted.at, "2026-07-27T09:00:00.000Z");
  assert.equal(byStep.approved.at, "2026-07-27T10:00:00.000Z");
  assert.equal(byStep.sent.at, "2026-07-27T11:00:00.000Z");
  assert.equal(byStep.opened.count, 2, "opened ×N — the ×N is the pixel count, never 'interested'");
  assert.equal(byStep.clicked.at, "2026-07-28T09:05:00.000Z");
  assert.equal(byStep.replied.at, "2026-07-29T08:00:00.000Z");
  assert.match(byStep.delivered.greyed!, /not tracked on email/, "email has no delivered signal — greyed with the reason (X25.5)");

  const hand = receiptStrip(null, receipts, null, "whatsapp");
  assert.match(hand[0].greyed!, /sent by hand/, "a hand-sent row shows the gap — absence of receipts is not absence of interest");
  assert.match(hand[1].greyed!, /sent by hand/);
  assert.equal(hand.find((s) => s.step === "delivered")!.greyed, null, "WhatsApp HAS a delivered signal — not greyed");
});

/* ── reply detection ── */

test("detectReply: only an inbound AFTER the send counts — our thread, or the same contact on the SAME channel; receipts never answer this", () => {
  const inbound: CommsMessage[] = [
    { id: "i-0", direction: "inbound", channel: "email", thread_ref: "t-1", contact_id: "ct-1", outreach_id: null, received_at: "2026-07-27T09:30:00.000Z", edited_by_human: null },
    { id: "i-1", direction: "inbound", channel: "email", thread_ref: "t-1", contact_id: "ct-1", outreach_id: null, received_at: "2026-07-28T08:00:00.000Z", edited_by_human: null },
  ];
  const ourSend: CommsMessage[] = [
    { id: "m-1", direction: "outbound", channel: "email", thread_ref: "t-1", contact_id: "ct-1", outreach_id: "o-1", received_at: "2026-07-27T11:00:00.000Z", edited_by_human: false },
  ];
  assert.equal(detectReply(OUT, inbound, ourSend), "2026-07-28T08:00:00.000Z");
  assert.equal(detectReply(OUT, [inbound[0]], ourSend), null, "before the send is not a reply");
  assert.equal(detectReply({ ...OUT, sent_at: null }, inbound, ourSend), null, "unsent has no reply question");
  // the contact fallback requires the SAME channel the outreach went out on —
  // a WhatsApp from the emailed contact is engagement, not provably the
  // email's answer, and the queue must not drop a warmed lead on it
  const waReply: CommsMessage = { ...inbound[1], id: "i-2", channel: "whatsapp", thread_ref: "chat-9" };
  assert.equal(detectReply(OUT, [waReply], ourSend), null, "cross-channel engagement is not this message's reply");
  const sameChannel: CommsMessage = { ...inbound[1], id: "i-3", thread_ref: null };
  assert.equal(detectReply(OUT, [sameChannel], []), "2026-07-28T08:00:00.000Z", "same contact, same channel, after the send");
  assert.equal(detectReply({ ...OUT, meta: {} }, [waReply], []), "2026-07-28T08:00:00.000Z", "via unknown = the contact match is permissive (best available), never restrictive");
});

/* ── the follow-up queue ── */

test("followUpQueue: warmed beats never_seen; a reply ends the question; not-yet-T waits; ordering is receipts alone", () => {
  const warmed = { ...OUT, id: "o-warm", meta: { ...OUT.meta, tracking: { opens: 4 } } };
  const seenOnce = { ...OUT, id: "o-once", sent_at: "2026-07-26T11:00:00.000Z", cooldown_until: "2026-07-29T11:00:00.000Z", meta: { ...OUT.meta, tracking: { opens: 1 } } };
  const neverSeen = { ...OUT, id: "o-never", sent_at: "2026-07-25T11:00:00.000Z", cooldown_until: "2026-07-28T11:00:00.000Z", meta: { ...OUT.meta, tracking: { opens: 0 } } };
  const answered = { ...OUT, id: "o-answered", meta: { ...OUT.meta, tracking: { opens: 9 } } };
  const tooEarly = { ...OUT, id: "o-early", cooldown_until: "2026-08-02T11:00:00.000Z", meta: { ...OUT.meta, tracking: { opens: 0 } } };
  const replies = new Map<string, string | null>([["o-answered", "2026-07-28T00:00:00.000Z"]]);

  const q = followUpQueue([warmed, seenOnce, neverSeen, answered, tooEarly], replies, NOW);
  assert.deepEqual(q.map((i) => i.outreach_id), ["o-warm", "o-once", "o-never"],
    "warmed → seen_once → never_seen, ordered by receipts and timestamps ONLY — no price, no willingness (X25.5)");
  assert.equal(q[0].situation, "warmed");
  assert.match(q[0].reason, /opened 4×/);
  assert.match(q[0].reason, /pixel fetch/, "the honesty caveat rides the reason — an open is not a human");
  assert.match(q[2].reason, /never evidence of no read/, "the never_seen line says what absence means");
  assert.match(q[2].suggested_action, /different angle or channel/);
});

/* ── why-not-sent ── */

test("whyNotSent: every state explains itself in one line", () => {
  assert.equal(whyNotSent(OUT, false, NOW), null, "sent has nothing to explain");
  assert.match(whyNotSent({ ...OUT, status: "proposed" }, false, NOW)!, /awaiting approval \(3d old/);
  assert.match(whyNotSent({ ...OUT, status: "approved", wave: 1 }, false, NOW)!, /in the send queue/);
  assert.match(whyNotSent({ ...OUT, status: "approved", wave: 2 }, false, NOW)!, /wave 2 waits for the wave-1 stagger/);
  assert.match(whyNotSent({ ...OUT, status: "approved", wave: 2 }, true, NOW)!, /in the send queue/, "stagger open releases wave 2");
  assert.match(whyNotSent({ ...OUT, status: "sending" }, false, NOW)!, /sending now/);
  assert.match(whyNotSent({ ...OUT, status: "blocked" }, false, NOW)!, /guardrails/);
  assert.match(whyNotSent({ ...OUT, status: "rejected", meta: { rejected_reason: "wrong owner" } }, false, NOW)!, /rejected: wrong owner/);
  assert.match(whyNotSent({ ...OUT, status: "expired", meta: {} }, false, NOW)!, /expired/);
});

test("waveStaggerOpen + channelMix", () => {
  assert.equal(waveStaggerOpen([], NOW), true, "no wave-1 send yet = open");
  assert.equal(waveStaggerOpen([{ ...OUT, sent_at: "2026-07-30T10:00:00.000Z" }], NOW), false, "a wave-1 send 2h ago holds the stagger");
  assert.equal(waveStaggerOpen([{ ...OUT, sent_at: "2026-07-28T10:00:00.000Z" }], NOW), true, "24h passed");
  // verify NEW-4: a legacy null-wave send must NOT hold the folder's stagger
  // closed — the worker's stagger query is .eq("wave", 1), so only wave === 1
  // counts, or the "waits for the stagger" line contradicts the worker
  assert.equal(waveStaggerOpen([{ ...OUT, wave: null, sent_at: "2026-07-30T10:00:00.000Z" }], NOW), true, "null-wave is not wave 1 — folder and worker agree");
  assert.deepEqual(channelMix([
    { channel: "email" }, { channel: "email" }, { channel: "whatsapp" },
  ] as CommsMessage[]), { email: 2, whatsapp: 1 });
});

/* ── the assembly, executed against the X26 acceptance shape ── */

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][]; columns: string[] | null };

/** Per-table fake with eq-filters APPLIED on plain columns (the assembly's
 *  direction split depends on them) and the projection honored. */
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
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
        rows.filter((r) => rec.filters.every(([m, c, v]) => m !== "eq" || c.includes("->>") || String(r[c]) === String(v)));
      const project = (r: Record<string, unknown>) => {
        if (!rec.columns || rec.columns.includes("*")) return r;
        const out: Record<string, unknown> = {};
        for (const c of rec.columns) if (c in r) out[c] = r[c];
        return out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ? project(filtered()[0]) : null, error: null });
      b.single = () => Promise.resolve({ data: filtered()[0] ? project(filtered()[0]) : null, error: null });
      b.insert = (payload: unknown) => { rec.op = "insert"; rec.payload = payload; return chain(); };
      b.update = (payload: unknown) => { rec.op = "update"; rec.payload = payload; return chain(); };
      b.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) =>
        Promise.resolve({ data: filtered().map(project), error: null }).then(ok, err);
      return b;
    },
  };
  return { client, ops };
}

test("the assembly: one counterparty, two channels, tracked-vs-recorded stated, receipts shown, the queue ordered by receipts alone (X26 acceptance)", async () => {
  const sentWa = { ...OUT, id: "o-2", meta: { to: "+905321112233", via: "whatsapp", tracked: false, tracking: {} }, sent_at: "2026-07-28T11:00:00.000Z", cooldown_until: "2026-07-31T11:00:00.000Z" };
  const proposed = { ...OUT, id: "o-3", status: "proposed", sent_at: null, cooldown_until: null, meta: {} };
  const tables = {
    outreach_log: [OUT, sentWa, proposed],
    companies: [{ id: "co-1", name: "Owner Co" }],
    contacts: [{
      id: "ct-1", company_id: "co-1", name: "Orhan", title: "Fleet manager", seniority: null,
      channel_ids: { email: [{ v: "ops@owner.com", status: "undeliverable", verified_at: "2026-07-29T00:00:00Z", source: "x25-receipt-bounced" }], wa: [{ v: "+905321112233", type: "mobile" }] },
    }],
    messages: [
      { id: "m-1", direction: "outbound", channel: "email", thread_ref: null, contact_id: "ct-1", outreach_id: "o-1", received_at: "2026-07-27T11:00:00.000Z", edited_by_human: false },
      { id: "m-2", direction: "outbound", channel: "whatsapp", thread_ref: "chat-9", contact_id: "ct-1", outreach_id: "o-2", received_at: "2026-07-28T11:00:00.000Z", edited_by_human: false },
      { id: "m-3", direction: "inbound", channel: "whatsapp", thread_ref: "chat-9", contact_id: "ct-1", outreach_id: null, received_at: "2026-07-29T09:00:00.000Z", edited_by_human: null },
    ],
    message_receipts: [
      { message_id: "m-1", outreach_id: "o-1", kind: "opened", occurred_at: "2026-07-27T15:00:00.000Z" },
      { message_id: "m-1", outreach_id: "o-1", kind: "opened", occurred_at: "2026-07-28T09:00:00.000Z" },
      { message_id: "m-1", outreach_id: "o-1", kind: "opened", occurred_at: "2026-07-29T10:00:00.000Z" },
      { message_id: "m-2", outreach_id: "o-2", kind: "read", occurred_at: "2026-07-28T12:00:00.000Z" },
    ],
  };
  const model = await assembleComms(fakeDb(tables as unknown as Record<string, Record<string, unknown>[]>).client as never, NOW);

  // the company reconstructs the history across two channels
  assert.equal(model.companies.length, 1);
  const co = model.companies[0] as {
    name: string; channel_mix: Record<string, number>;
    threads: { outreach_id: string | null; tracked: boolean; state: string; why_not_sent: string | null;
      receipts_rollup: { opens: number; reads: number }; messages: { id: string; strip: { step: string; at: string | null; greyed: string | null; count?: number }[] | null }[] }[];
  };
  assert.equal(co.name, "Owner Co");
  assert.equal(co.channel_mix.whatsapp, 2);
  assert.equal(co.channel_mix.email, 1);

  const emailThread = co.threads.find((t) => t.outreach_id === "o-1")!;
  assert.equal(emailThread.tracked, true, "tracked is stated per message/thread");
  assert.equal(emailThread.receipts_rollup.opens, 3, "open receipts shown where they exist");
  const waThread = co.threads.find((t) => t.outreach_id === "o-2")!;
  assert.equal(waThread.tracked, false, "the untracked row SAYS so — absence of receipts is not absence of interest");
  assert.equal(waThread.receipts_rollup.reads, 1, "the read receipt shows on the untracked row");
  const proposedThread = co.threads.find((t) => t.outreach_id === "o-3")!;
  assert.match(proposedThread.why_not_sent!, /awaiting approval/);

  // per-message strips: the email shows opened ×3; the reply lands on the wa thread
  const m1 = emailThread.messages.find((m) => m.id === "m-1")!;
  assert.equal(m1.strip!.find((s) => s.step === "opened")!.count, 3);
  const m2 = waThread.messages.find((m) => m.id === "m-2")!;
  assert.ok(m2.strip!.find((s) => s.step === "replied")!.at, "the inbound answer completes the strip");

  // the queue: o-1 warmed (3 opens, no reply); o-2 answered (leaves the queue)
  assert.equal(model.queue.length, 1);
  const q = model.queue[0] as { outreach_id: string; situation: string; company: string; person: string };
  assert.equal(q.outreach_id, "o-1");
  assert.equal(q.situation, "warmed");
  assert.equal(q.company, "Owner Co");
  assert.equal(q.person, "Orhan");

  // the deliverability lane carries the bounced address
  assert.equal(model.deliverability.length, 1);
  assert.equal((model.deliverability[0] as { address: string }).address, "ops@owner.com");

  // the honesty note is on the payload — the product states its own limits
  assert.match(model.honesty, /pixel fetch, not a human/);
  assert.match(model.honesty, /never evidence of no read/);
});

test("the plane boundary: the assembly reads nothing outside the private plane", async () => {
  const db = fakeDb({ outreach_log: [], messages: [], message_receipts: [], companies: [], contacts: [] });
  await assembleComms(db.client as never, NOW);
  const allowed = new Set(["outreach_log", "messages", "message_receipts", "companies", "contacts"]);
  for (const op of db.ops) {
    assert.ok(allowed.has(op.table), `/comms read ${op.table} — the folder is private-plane only (X26)`);
  }
});

/* ── bounty round 1 — the fixes, each executed ───────────────────────────── */

test("M1: the queue reads the LEDGER's opens, not the jsonb rollup — the screen and the queue cannot contradict", () => {
  // 5 opened receipts in the ledger, meta.tracking missing (a rollup-write
  // failure left it behind): the thread shows opened ×5 — the queue must too.
  const rollupBehind = { ...OUT, id: "o-div", meta: { ...OUT.meta, tracking: { opens: 0 } } };
  const q = followUpQueue([rollupBehind], new Map(), NOW, new Map([["o-div", 5]]));
  assert.equal(q.length, 1);
  assert.equal(q[0].situation, "warmed", "X25.4: the table is the ledger of record — it wins over the cache");
  assert.equal(q[0].opens, 5);
  // …and without the map, the rollup is the fallback cache (pure callers)
  const fallback = followUpQueue([rollupBehind], new Map(), NOW);
  assert.equal(fallback[0].situation, "never_seen");
});

test("M2: another tenant's wave-1 cadence does NOT suppress our wave-2 (the stagger is per-tenant)", async () => {
  const { runOutreachSend } = await import("../lib/outreach/send");
  process.env.UNIPILE_API_KEY = "k";
  process.env.UNIPILE_DSN = "https://dsn.test/api/v1";
  process.env.R2_ACCOUNT_ID = "acct";
  process.env.R2_ACCESS_KEY_ID = "key";
  process.env.R2_SECRET_ACCESS_KEY = "secret";
  const emailCalls: string[] = [];
  globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
    const u = String(url instanceof Request ? url.url : url);
    if (u.endsWith("/emails")) {
      emailCalls.push(JSON.parse(init?.body ?? "{}").tracking_options?.label ?? "unlabeled");
      return new Response(JSON.stringify({ object: "EmailSent", tracking_id: "trk-1" }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const ourWave2 = {
    id: "o-a2", tenant_id: "tenant-A", counterparty_id: "co-1", contact_id: "ct-1", imo: null,
    cargo_order_id: null, approved_by: "u-1", wave: 2, status: "approved", sent_at: null,
    meta: { draft: { subject: "s", text: "t" } },
  };
  const theirWave1Sent = {
    id: "o-b1", tenant_id: "tenant-B", counterparty_id: "co-2", contact_id: null, imo: null,
    cargo_order_id: null, approved_by: "u-2", wave: 1, status: "sent",
    sent_at: new Date(Date.now() - 30 * 60_000).toISOString(), // 30 min ago — the GLOBAL stagger would be closed
    meta: { draft: { subject: "s", text: "t" } },
  };
  const db = fakeDb({
    outreach_log: [ourWave2, theirWave1Sent] as unknown as Record<string, unknown>[],
    contacts: [{ id: "ct-1", channel_ids: { email: [{ v: "ops@owner.com" }] } }],
    channel_accounts: [{ provider_account_id: "acc-1", channel: "email", status: "active", tenant_id: "tenant-A" }],
    tenants: [{ tracking_enabled: true }],
    messages: [],
  });
  await runOutreachSend(10, db.client as never);
  // Pre-fix: the global stagger (tenant B sent 30 min ago) excluded o-a2 from
  // `due` — no claim op, no send, and the folder's "in the send queue" line
  // lied. Post-fix: tenant A's own stagger is open, the row is claimed.
  const claimForA = db.ops.find(
    (o) => o.op === "update"
      && (o.payload as { status?: string }).status === "sending"
      && o.filters.some(([m, c, v]) => m === "eq" && c === "id" && v === "o-a2"),
  );
  assert.ok(claimForA, "tenant A's wave-2 must be due when TENANT A's stagger is open — another tenant's wave-1 is irrelevant");
  assert.ok(emailCalls.includes("o-a2"), "the send carried o-a2's label");
});

test("M3: an inbound-only counterparty appears as a correspondence thread — the folder's purpose is 'with whom we communicated'", async () => {
  const tables = {
    outreach_log: [],
    companies: [{ id: "co-9", name: "Owner Nine" }],
    contacts: [{ id: "ct-9", company_id: "co-9", name: "Nina", title: null, seniority: null, channel_ids: { email: [{ v: "nina@nine.co" }] } }],
    messages: [
      { id: "i-9", direction: "inbound", channel: "email", thread_ref: "t-9", contact_id: "ct-9", outreach_id: null, received_at: "2026-07-29T08:00:00.000Z", edited_by_human: null },
    ],
    message_receipts: [],
  };
  const model = await assembleComms(fakeDb(tables as unknown as Record<string, Record<string, unknown>[]>).client as never, NOW);
  assert.equal(model.companies.length, 1, "zero outreach must not mean zero folder — that empty state lied");
  const co = model.companies[0] as { name: string; threads: { state: string; thread_ref?: string }[] };
  assert.equal(co.name, "Owner Nine");
  assert.equal(co.threads[0].state, "correspondence");
  assert.equal(co.threads[0].thread_ref, "t-9");
  assert.equal(model.queue.length, 0, "no sends = no follow-ups");
});

test("M4: the companies/contacts fetches chunk at 200 ids (a 19.5 KB GET URL 414s the biggest tenants)", async () => {
  const big = Array.from({ length: 250 }, (_, i) => ({
    ...OUT, id: `o-${i}`, counterparty_id: `co-${i}`,
  }));
  const db = fakeDb({
    outreach_log: big as unknown as Record<string, unknown>[],
    messages: [], message_receipts: [], companies: [], contacts: [],
  });
  await assembleComms(db.client as never, NOW);
  const companyReads = db.ops.filter((o) => o.table === "companies" && o.op === "select").length;
  const contactReads = db.ops.filter((o) => o.table === "contacts" && o.op === "select").length;
  assert.equal(companyReads, 2, "250 ids → two 200-bounded chunks");
  assert.equal(contactReads, 2, "contacts by company chunk the same way (the by-id pass has nothing to add)");
});

test("L1/L2: malformed dates degrade loud or safe — never silently empty the queue", () => {
  const garbageSent = { ...OUT, sent_at: "not-a-date" };
  const inbound: CommsMessage[] = [
    { id: "i-0", direction: "inbound", channel: "email", thread_ref: null, contact_id: "ct-1", outreach_id: null, received_at: "2026-07-01T09:30:00.000Z", edited_by_human: null },
  ];
  assert.equal(detectReply(garbageSent, inbound, []), null, "NaN sent_at inverted the time gate — a PRE-send inbound became a reply and emptied the queue");

  const garbageCooldown = { ...OUT, cooldown_until: "garbage", meta: { ...OUT.meta, tracking: { opens: 0 } } };
  const q = followUpQueue([garbageCooldown], new Map(), NOW);
  assert.equal(q.length, 1, "a malformed cooldown falls back to sent+72h — a queue must not swallow due work");
  assert.equal(q[0].situation, "never_seen");
});

test("L3: a hand-send's `sent` step dates from the message itself, not the vendor's clock", () => {
  const receipts: CommsReceipt[] = [
    { message_id: "m-2", outreach_id: null, kind: "read", occurred_at: "2026-07-28T09:50:00.000Z" }, // vendor clock −10 min
  ];
  const steps = receiptStrip(null, receipts, null, "whatsapp", "2026-07-28T10:00:00.000Z");
  assert.equal(steps.find((s) => s.step === "sent")!.at, "2026-07-28T10:00:00.000Z", "the message's own stamp wins over the earliest receipt");
  // …and the receipt time is the last resort only
  const noMsg = receiptStrip(null, receipts, null, "whatsapp");
  assert.equal(noMsg.find((s) => s.step === "sent")!.at, "2026-07-28T09:50:00.000Z");
});
