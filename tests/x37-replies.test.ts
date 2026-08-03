/**
 * X37 — reply-confirmed contacts: the verdict→graph machinery executed per
 * golden verdict, the primary-route ranking, and the decay's one hard rule.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyVerdict, rankContactsForOutreach, decayDecision, markChannelEntry,
  REPLY_VERDICTS, PENDING_DECAY_DAYS,
} from "../lib/contacts/reply-status";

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
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte", "ilike"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (m !== "order" && m !== "limit" && m !== "select") rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.maybeSingle = () => Promise.resolve({ data: rows[0] ?? null, error: null });
      b.single = () => Promise.resolve(rec.op === "insert" && rec.payload
        ? { data: rec.payload, error: null }
        : { data: rows[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.delete = () => { rec.op = "delete"; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok);
      return b;
    },
  };
  return { client, ops };
}

const MSG = { id: "m-1", sender: "osman@polat.co", channel: "email", at: "2026-07-30T10:00:00.000Z" };
const CONTACT = { id: "ct-1", company_id: "co-1", reply_status: "pending" as string | null, channel_ids: { email: [{ v: "osman@polat.co" }] } };
const J = (verdict: string, over: Record<string, unknown> = {}) => ({
  verdict: verdict as never, quoted_line: "thanks but regret not", has_business_content: false, referral: null, modelId: "test-model",
  ...over,
});

test("business_declined still CONFIRMS — the chip on contact AND channel, links refreshed (the Osman Polat rule)", async () => {
  const db = fakeDb({ vessel_contacts: [{ id: "vc-1" }] });
  const out = await applyVerdict(db.client as never, { tenantId: "t-1", contact: CONTACT, message: MSG, judgment: J("business_declined") });
  assert.equal(out.action, "chipped");
  const write = db.ops.find((o) => o.table === "contacts" && o.op === "update")!.payload as Record<string, unknown>;
  assert.equal(write.reply_status, "confirmed", "the decline is about the stem, not the channel");
  const emails = (write.channel_ids as { email: { v: string; reply_status?: string }[] }).email;
  assert.equal(emails[0].reply_status, "confirmed", "the answering channel is marked too");
  const ev = write.confirmation_evidence as Record<string, unknown>;
  assert.equal(ev.message_ref, "m-1", "WHICH message decided it, stored");
  assert.equal(ev.quoted_line, "thanks but regret not", "always quotable (X29)");
  assert.ok(db.ops.some((o) => o.table === "vessel_contacts" && o.op === "update"), "last_seen refreshed on the links");
});

test("wrong_contact: the link is written NEGATIVE + re-resolution enqueued + tombstone kept (X39.5 supersedes X37.3 deletion)", async () => {
  const db = fakeDb({ vessel_contacts: [{ id: "vc-1", imo: 1234567, vessel_name: "ZIFONA" }] });
  const out = await applyVerdict(db.client as never, { tenantId: "t-1", contact: CONTACT, message: MSG, judgment: J("wrong_contact") });
  assert.equal(out.action, "tombstoned");
  const tomb = db.ops.find((o) => o.table === "contact_suppression" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(tomb.channel_id, "osman@polat.co");
  assert.match(String(tomb.reason), /wrong_contact/);
  assert.ok(!db.ops.some((o) => o.table === "vessel_contacts" && o.op === "delete"), "the link is NOT deleted — a denial is evidence, kept quotable");
  const neg = db.ops.find((o) => o.table === "vessel_contacts" && o.op === "update")!.payload as Record<string, unknown>;
  assert.equal(neg.sign, -1, "the counterparty's own denial supersedes every tier — the link goes negative");
  assert.equal(neg.source_tier, "counterparty_said");
  assert.equal(neg.as_of, MSG.at, "dated when the denial was true — the reply date");
  const reset = db.ops.find((o) => o.table === "vessel_aliases" && o.op === "update")!.payload as Record<string, unknown>;
  assert.equal(reset.imo, null, "the vessel is enqueued for re-resolution through the X35 ladder");
  assert.equal(reset.find_attempts, 0);
  assert.match(String(reset.find_note), /re-resolution enqueued/);
  const write = db.ops.find((o) => o.table === "contacts" && o.op === "update")!.payload as Record<string, unknown>;
  assert.equal(write.company_id, null, "removed from the company — the person stays, tombstoned, never re-bought");
});

test("redirect: the referral lands user_supplied-grade on the company, referrer redirected (Cuneyd's shape)", async () => {
  const db = fakeDb({});
  const referral = { name: "Cuneyd Buyukkoroglu", company: "DEVBULK", channel: "email" as const, address: "dry@deval.com" };
  const out = await applyVerdict(db.client as never, { tenantId: "t-1", contact: CONTACT, message: MSG, judgment: J("redirect", { referral }) });
  assert.equal(out.action, "referred");
  const ins = db.ops.find((o) => o.table === "contacts" && o.op === "insert")!.payload as Record<string, unknown>;
  assert.equal(ins.source, "counterparty_referral", "a counterparty naming their own colleague outranks any registry");
  assert.equal(ins.confirmation_tier, "user_supplied");
  assert.equal(ins.reply_status, "pending", "untested — worth one attempt (X37.4.3)");
  const referrer = db.ops.find((o) => o.table === "contacts" && o.op === "update")!.payload as Record<string, unknown>;
  assert.equal(referrer.reply_status, "redirected");
});

test("wrong_channel WITH business content: the channel dies, the person keeps the chip (Traba)", async () => {
  const db = fakeDb({});
  const out = await applyVerdict(db.client as never, { tenantId: "t-1", contact: CONTACT, message: MSG, judgment: J("wrong_channel", { has_business_content: true }) });
  assert.equal(out.action, "channel_suppressed");
  assert.match(out.note, /person confirmed/);
  assert.ok(db.ops.some((o) => o.table === "contact_suppression" && o.op === "insert"), "the channel is tombstoned");
  const write = db.ops.find((o) => o.table === "contacts" && o.op === "update")!.payload as Record<string, unknown>;
  assert.equal(write.reply_status, "confirmed", "CONFIRMED person on a WRONG channel");
});

test("wrong_channel WITHOUT business: channel dies, person keeps their status", async () => {
  const db = fakeDb({});
  await applyVerdict(db.client as never, { tenantId: "t-1", contact: CONTACT, message: MSG, judgment: J("wrong_channel") });
  const write = db.ops.find((o) => o.table === "contacts" && o.op === "update")!.payload as Record<string, unknown>;
  assert.ok(!("reply_status" in write), "no chip without business content");
});

test("counter_question resolves NOTHING — stays pending, conversation_open; noise changes nothing", async () => {
  const db = fakeDb({});
  const out = await applyVerdict(db.client as never, { tenantId: "t-1", contact: CONTACT, message: MSG, judgment: J("counter_question") });
  assert.equal(out.action, "conversation_open");
  const write = db.ops.find((o) => o.table === "contacts" && o.op === "update")!.payload as Record<string, unknown>;
  assert.ok(!("reply_status" in write), "the contact stays pending — the model must not force a verdict");
  assert.equal((write.confirmation_evidence as Record<string, unknown>).conversation_open, true, "the desk owes the next turn (Kyra)");

  const db2 = fakeDb({});
  const out2 = await applyVerdict(db2.client as never, { tenantId: "t-1", contact: CONTACT, message: MSG, judgment: J("noise") });
  assert.equal(out2.action, "none");
  assert.equal(db2.ops.length, 0, "noise touches nothing — no state change, no verdict on the contact");
});

test("X37.4 primary-route ranking: confirmed > redirected > pending > untested > unresponsive LAST, wrong_contact never picked", () => {
  const ranked = rankContactsForOutreach([
    { id: "u", reply_status: "unresponsive" },
    { id: "p", reply_status: "pending" },
    { id: "c", reply_status: "confirmed" },
    { id: "w", reply_status: "wrong_contact" },
    { id: "n", reply_status: null },
    { id: "r", reply_status: "redirected" },
  ]);
  assert.deepEqual(ranked.map((c) => c.id), ["c", "r", "p", "n", "u"],
    "a live conversation beats everything; an address that ignored two campaigns is LAST, never auto-primary");
});

test("X37.5 the decay's one hard rule: never demote a thread that ends on THEIR message", () => {
  const now = "2026-07-31T12:00:00.000Z";
  const old = new Date(Date.parse(now) - (PENDING_DECAY_DAYS + 1) * 86_400_000).toISOString();
  assert.deepEqual(decayDecision({ reply_status: "pending", lastOutboundAt: old, threadEndsOnTheirMessage: false, now }),
    { demote: true, conversation_open: false }, "14 days of silence on our side = unresponsive");
  assert.deepEqual(decayDecision({ reply_status: "pending", lastOutboundAt: old, threadEndsOnTheirMessage: true, now }),
    { demote: false, conversation_open: true }, "a counterparty who answered and got silence from us is not unresponsive — WE are (Kyra)");
  assert.deepEqual(decayDecision({ reply_status: "pending", lastOutboundAt: now, threadEndsOnTheirMessage: false, now }),
    { demote: false, conversation_open: false }, "inside the window, nothing moves");
  assert.deepEqual(decayDecision({ reply_status: "confirmed", lastOutboundAt: old, threadEndsOnTheirMessage: false, now }),
    { demote: false, conversation_open: false }, "decay never touches a confirmed chip");
});

test("markChannelEntry marks only the matching channel, email case-insensitive, phones by digits", () => {
  const ids = { email: [{ v: "Osman@Polat.co" }, { v: "other@polat.co" }], wa: [{ v: "+90 532 616 55 63" }] };
  const out = markChannelEntry(ids, "whatsapp", "+905326165563", "confirmed") as { wa: { v: string; reply_status?: string }[] };
  assert.equal(out.wa[0].reply_status, "confirmed");
  const out2 = markChannelEntry(ids, "email", "osman@polat.co", "confirmed") as { email: { v: string; reply_status?: string }[] };
  assert.equal(out2.email[0].reply_status, "confirmed");
  assert.equal(out2.email[1].reply_status, undefined, "the other address is untouched");
});

test("the verdict vocabulary and the prompt doctrine cover every golden case (X37.6)", () => {
  for (const v of ["business_engaged", "business_declined", "wrong_contact", "redirect", "wrong_channel", "counter_question", "noise"]) {
    assert.ok((REPLY_VERDICTS as readonly string[]).includes(v), v);
  }
  const src = readFileSync(new URL("../lib/contacts/reply-status.ts", import.meta.url), "utf8");
  assert.match(src, /never force a verdict/i, "the counter_question rule lives in the prompt");
  assert.match(src, /decline is about the stem/i, "business_declined still confirms — in the prompt");
  assert.match(src, /person keeps the chip|keeps the chip/i, "the Traba rule — in the prompt");
});
