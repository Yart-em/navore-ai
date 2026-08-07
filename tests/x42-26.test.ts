/**
 * X42.26 — the INVERTED admission gate: process everything except the
 * ignore list. The doctrine tests for the new rule; the X28.5 allowlist
 * suite was rewritten in place (x28-5.test.ts) — this file pins the pieces
 * that did not exist before: the learn-once judgement and the pagination.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { admitSender, loadSenderGate, type SenderGate } from "../lib/pipeline/extract-admission";
import { fakeSupabase } from "./fake-supabase";

const admissionSrc = readFileSync(new URL("../lib/pipeline/extract-admission.ts", import.meta.url), "utf8");
const extractSrc = readFileSync(new URL("../lib/pipeline/extract.ts", import.meta.url), "utf8");

test("X42.26: the doctrine — default-admit, refusal only on the ignore list, no blessed, no hold", () => {
  const gate: SenderGate = { suppressed: new Map(), truncated: [] };
  assert.deepEqual(admitSender({ sender: "brand-new@counterparty.co", is_own_origin: false }, gate),
    { admit: true, reason: "default" }, "a fresh address is the most valuable class of inbound");
  // the Admission type cannot even EXPRESS a hold anymore (comments may NAME
  // the dead concepts — the doctrine notes do; code may not use them)
  const src = admissionSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  assert.ok(!src.includes('"hold"'), "the hold action is deleted from the type");
  assert.ok(!src.includes("blessed"), "the blessed set is deleted from the gate's code");
  assert.ok(!src.includes("unmined"), "unmined is not a state anymore");
});

test("X42.26: the suppression read paginates until a short page — the 1,000-row cap cannot silently bless a partial list", async () => {
  const rows = Array.from({ length: 2100 }, (_, i) => ({
    id: i + 1, tenant_id: "t-1", channel_id: `junk${i}@bulk.io`, reason: "bulk blast", cleared_at: null,
  }));
  const { db } = fakeSupabase({ contact_suppression: rows as never });
  const gate = await loadSenderGate(db as never, "t-1");
  assert.ok(gate.suppressed.has("junk2099@bulk.io"), "the final page's row is loaded");
  assert.ok(gate.suppressed.has("junk0@bulk.io"), "the first page's row is loaded");
  assert.match(admissionSrc, /\.range\(from, from \+ GATE_PAGE - 1\)/, "range-paged, not a single limit");
});

test("X42.26: the extract lane's hold machinery is gone from the scan and the write path", () => {
  assert.ok(!extractSrc.includes("gate_held_until.lte"), "the scan no longer excludes held rows");
  assert.ok(!extractSrc.includes("GATE_HELD_MS)"), "no hold window is written");
  assert.ok(!extractSrc.includes('gate: "held_unmined"'), "the hold mark is never written");
  // the hold-completion inversion: legacy held rows re-enter and process
  assert.ok(extractSrc.includes("admitted_default"), "the default-admit counter exists");
});

test("X42.26: the learn-once judge runs the cheap kill stages and suppresses the SENDER", () => {
  assert.ok(extractSrc.includes("domainKill(m.sender!)"), "stage 1 domain");
  assert.ok(extractSrc.includes("subjectKill(subjects.get(m.id"), "stage 2 subject");
  assert.ok(extractSrc.includes("judgeCounterparty("), "stage 3 body — the cheap classification");
  assert.ok(extractSrc.includes("await suppress(db, m.tenant_id, m.sender!"), "a kill writes the SENDER to the ignore list");
  assert.ok(extractSrc.includes("judgedSenders"), "once per sender per run");
  assert.ok(extractSrc.includes("new_senders_judged") && extractSrc.includes("learn_once_killed"), "both counters land in stats");
  // the killed row is terminal WITHOUT a model call — it never reaches step 4
  assert.ok(extractSrc.includes("killedNow.has(m.sender.trim().toLowerCase())"), "a killed sender's row takes no model call");
});

test("X42.26: a failed judge NEVER blocks a new sender — the default is admit", () => {
  assert.ok(extractSrc.includes("admitted by default"), "the catch path admits, named");
});
