import { test } from "node:test";
import assert from "node:assert/strict";
import { extractJson } from "../lib/openrouter";
import { isRetryAsk, latestUsablePlan } from "../lib/copilot/runner";
import { catalogText } from "../lib/copilot/registry";
import { persistClarifyingReply } from "../lib/chat/turn";
import { fakeSupabase } from "./fake-supabase";

/**
 * X20 — chat reliability hardening. X20.3: composer JSON survives
 * decoration. X20.2: retry asks reuse the persisted plan. X20.1d: a
 * clarifying reply that cannot persist is not shown.
 */

test("X20.3: raw JSON parses; ONE fence wrapper strips; prose-wrapped balanced object extracts", () => {
  assert.deepEqual(extractJson('{"a": 1}'), { a: 1 });
  assert.deepEqual(extractJson("```json\n{\"a\": 1}\n```"), { a: 1 });
  assert.deepEqual(extractJson("```\n{\"a\": 1}\n```"), { a: 1 });
  assert.deepEqual(extractJson('Here is the answer:\n{"a": 1, "b": {"c": "}"}}\nHope that helps.'), { a: 1, b: { c: "}" } });
  assert.deepEqual(extractJson('prefix {"x": "\\"quoted\\"}"} suffix'), { x: '"quoted"}' });
  assert.throws(() => extractJson("no json here at all"), SyntaxError, "the ORIGINAL parse error propagates — tolerance is not a new failure mode");
});

test("X20.2: retry grammar is whole-message and small; real asks never match", () => {
  for (const m of ["try again", "again", "retry", "once more", "go again", "same question", "still waiting", "any answer", "?", "??", "go on"]) {
    assert.equal(isRetryAsk(m), true, m);
  }
  for (const m of [
    "try again with a different vessel class",
    "again, what about the Danube coasters",
    "can you retry the estimate for 30k mt",
    "retry the port to Constanța instead",
    "what's open in the Black Sea",
  ]) {
    assert.equal(isRetryAsk(m), false, m);
  }
});

const planOutcome = (id: string, created: string, over: Record<string, unknown> = {}) => ({
  id, thread_id: "t", kind: "retrieval_plan" as const, created_at: created,
  payload: {
    ask_type: "tonnage_screening", calls: [{ capability: "tonnage_search", args: { area: "black sea" } }],
    inferences: [], not_fetching: [], clarify: null, stretch: null, model: "moonshotai/kimi-k3",
    ...over,
  },
});

test("X20.2: latestUsablePlan takes the newest NON-degraded plan; degraded plans are skipped", () => {
  const usable = latestUsablePlan([
    planOutcome("old", "2026-07-01T00:00:00Z"),
    planOutcome("degraded", "2026-07-02T00:00:00Z", { degraded: "planner timeout", ask_type: undefined }),
  ]);
  assert.equal(usable?.reusedFrom, "old");
  assert.equal(usable?.plan.ask_type, "tonnage_screening");
  assert.equal(usable?.plan.calls.length, 1);
  assert.equal(latestUsablePlan([planOutcome("d", "2026-07-01T00:00:00Z", { degraded: "x", ask_type: undefined })]), null);
});

test("X20.2: the catalog is compressed — bounded doctrine lines with arg names", () => {
  const t = catalogText();
  const lines = t.split("\n");
  // 7,200: raised from 6,000 on 2026-08-09. The ~700 extra chars are the arg
  // CONTRACTS (enum values, ranges, defaults) — the first live turn-trace
  // showed the planner writing option_direction "OO"/"owner" against an
  // owners|charterers enum it had never been shown, making run_matching
  // unreachable in BOTH plans. A bound the model cannot see is a bound it can
  // only violate; ~175 tokens is cheap against a plan that cannot fire.
  // 7,400: raised from 7,200 on 2026-08-10 — the ~90 extra chars are
  // propose_risk_area's line (X44.11 layer 2). The seat cannot nominate an
  // area it cannot name (X14.1c: instrument granularity is plan granularity).
  // 7,400: raised from 7,200 on 2026-08-10 — the ~90 extra chars are
  // propose_risk_area's line (X44.11 layer 2). The seat cannot nominate an
  // area it cannot name (X14.1c: instrument granularity is plan granularity).
  // 8,200: raised from 7,400 on 2026-08-11 — basin_fleet_read's doctrine line
  // (X44.7: the seat cannot ask "who trades this basin" about an instrument
  // it cannot name).
  // 8,500: raised from 8,200 on 2026-08-15 — the ~550 extra chars are X51.5(a)'s
  // three lines (tce_rank, contact_lanes, compose_board). Same reason as every
  // raise before it: the resolution loop cannot ask for the money, the contact
  // lanes or the final board unless it can NAME them (X14.1c). The lines were
  // trimmed to their doctrine before the bound moved, not instead of moving it.
  // 9,000: raised again on 2026-08-16 for X51.6 — register_order (the seat acts
  // rather than handing the desk a to-do) and enrich_contacts (its only
  // real-money call), plus the TIME-based repricing of the AIS entries, which
  // is longer than the dollar framing because minutes need a comparison to be
  // meaningful ("a census you did not need is an hour you do not have").
  assert.ok(t.length < 9000, `${t.length} chars — the planner's largest token block must stay small`);
  assert.ok(t.includes("option_direction?:owners|charterers"), "enum contracts ride the catalog — the exact miss the trace caught");
  assert.ok(/window_days:num 7\.\.365=30/.test(t), "ranges and defaults ride too");
  assert.ok(lines.length >= 25, "every capability still listed");
  assert.ok(lines[0].includes("tonnage_search [read]"));
  assert.ok(lines[0].includes("args: {"), "arg names ride the compressed line");
});

const TENANT = "11111111-1111-4111-8111-111111111111";
const THREAD = "22222222-2222-4222-8222-222222222222";

test("X20.1d: a clarifying reply that cannot persist is NOT shown (transcripts never diverge)", async () => {
  const { db, writes } = fakeSupabase({}, { errors: { chat_messages: { message: "db down" } } });
  const warnings: string[] = [];
  const id = await persistClarifyingReply(db, { tenant_id: TENANT, thread_id: THREAD }, "one question?", ["p1"], warnings);
  assert.equal(id, null, "persist failed → the question is NOT asked");
  assert.ok(warnings.some((w) => /NOT shown/.test(w)), "the degrade is named");
  const { db: db2, writes: writes2 } = fakeSupabase({ chat_messages: [] });
  const okId = await persistClarifyingReply(db2, { tenant_id: TENANT, thread_id: THREAD }, "one question?", ["p1"], []);
  assert.ok(okId != null);
  const row = writes2.find((w) => w.table === "chat_messages")!.row as Record<string, unknown>;
  assert.equal(row.role, "assistant");
});
