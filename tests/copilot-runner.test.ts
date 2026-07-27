import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { runSourcingLoop, type SourcingLoopInput } from "../lib/copilot/runner";
import { CAPABILITY_REGISTRY } from "../lib/copilot/registry";
import { fakeSupabase } from "./fake-supabase";
import type { RetrievalPlanT } from "../lib/copilot/planner";

/**
 * X12.2 runner, driven directly (round-2's F6: every sequencing fix had
 * probe coverage only). The fake db echoes writes and serves seeded reads;
 * plan is INJECTED, so no model is involved — the planner is not the unit
 * under test here.
 */

const NOW = new Date("2026-07-27T12:00:00Z");

const baseInput = (over: Partial<SourcingLoopInput> = {}): SourcingLoopInput => {
  const { db } = fakeSupabase({});
  return {
    db,
    tenantId: "t-1",
    threadId: "th-1",
    deskId: null,
    userMessage: "test ask",
    windowSummary: "(test window)",
    priorOutcomes: [],
    now: NOW,
    ...over,
  };
};

const plan = (calls: RetrievalPlanT["calls"], over: Partial<RetrievalPlanT> = {}): RetrievalPlanT => ({
  ask_type: "tonnage_screening",
  calls,
  inferences: [],
  not_fetching: [],
  clarify: null,
  stretch: null,
  ...over,
});

const dist = (from: string, to: string) => ({ capability: "route_distance", args: { from, to }, why: "test" });

test("the engine cap counts VALIDATED calls — a bad-args call no longer burns it", async () => {
  const { db, writes } = fakeSupabase({});
  const r = await runSourcingLoop(baseInput({
    db,
    plan: plan([
      { capability: "route_distance", args: {}, why: null }, // bad args — dropped
      dist("NLRTM", "BRSSZ"),
      dist("BRSSZ", "CNSHA"),
    ]),
  }));
  // results are executed-first, then dropped — and the bad-args call did NOT
  // burn an engine slot, so both valid calls ran
  const statuses = r.results.map((x) => `${x.capability}:${x.status}`);
  assert.deepEqual(statuses, ["route_distance:ok", "route_distance:ok", "route_distance:dropped"]);
  assert.match(r.results[2].note!, /args rejected/);
  // the two valid runs each persisted an engine_run outcome
  assert.equal(writes.filter((w) => w.table === "stage_outcomes" && (w.row as { kind?: string }).kind === "engine_run").length, 2);
});

test("a third engine call is dropped AND named, with a gap unit in the window", async () => {
  const r = await runSourcingLoop(baseInput({
    plan: plan([dist("NLRTM", "BRSSZ"), dist("BRSSZ", "CNSHA"), dist("SGSIN", "JPOSA")]),
  }));
  assert.equal(r.results.filter((x) => x.status === "ok").length, 2);
  const drop = r.results.find((x) => x.status === "dropped")!;
  assert.match(drop.note!, /over the engine cap/);
  assert.match(drop.note!, /NOT substituted/);
  const gapUnit = r.retrieved.find((u) => u.kind === "gap");
  assert.ok(gapUnit, "the drop must be named in the reply window");
  assert.match(gapUnit!.text, /route_distance: unavailable/);
});

test("an errored capability lands as a gap unit — the failure is visible to compose", async () => {
  const { db } = fakeSupabase({}, { errors: { insurance_context: { message: "permission denied" } } });
  const r = await runSourcingLoop(baseInput({
    db,
    plan: plan([{ capability: "insurance_read", args: {}, why: null }, dist("NLRTM", "BRSSZ")]),
  }));
  const err = r.results.find((x) => x.capability === "insurance_read")!;
  assert.equal(err.status, "error");
  assert.match(err.note!, /permission denied/);
  assert.ok(r.retrieved.some((u) => u.kind === "gap" && u.text.includes("insurance_read")), "the error is NAMED in the window");
  assert.ok(r.retrieved.some((u) => u.kind === "route_distance"), "the healthy call is unaffected");
});

test("calls past the call cap are dropped and NAMED per call", async () => {
  const calls = Array.from({ length: 10 }, (_, i) => ({ capability: "insurance_read", args: { jwc_area: `z${i}` }, why: null }));
  const { db } = fakeSupabase({});
  const r = await runSourcingLoop(baseInput({ db, plan: plan(calls) }));
  assert.equal(r.results.filter((x) => x.status === "ok").length, 8);
  const drops = r.results.filter((x) => x.status === "dropped");
  assert.equal(drops.length, 2);
  assert.ok(drops.every((x) => /over the call cap/.test(x.note!)));
  assert.ok(r.warnings.some((w) => w.includes("10 calls")));
});

test("an unknown capability is dropped by name, never executed", async () => {
  const r = await runSourcingLoop(baseInput({ plan: plan([{ capability: "send_outreach", args: {}, why: null }]) }));
  assert.equal(r.results[0].status, "dropped");
  assert.match(r.results[0].note!, /unknown capability/);
});

test("reuse: a fresh same-input outcome is a READ; freshness-0 and P&C never reuse", async () => {
  const reuseRow = {
    id: "11111111-1111-4111-8111-111111111111",
    thread_id: "th-1",
    kind: "engine_run",
    payload: { capability: "route_distance", result: { summary: "cached", payload: {}, evidence_refs: [], gaps: [] } },
    created_at: new Date(NOW.getTime() - 3600_000).toISOString(),
  };
  // 1. reuse fires for an engine capability with a seeded outcome
  const { db: dbReuse } = fakeSupabase({ stage_outcomes: [reuseRow] });
  const r1 = await runSourcingLoop(baseInput({ db: dbReuse, plan: plan([dist("NLRTM", "BRSSZ")]) }));
  assert.equal(r1.results[0].status, "reused");
  assert.equal(r1.results[0].result?.summary, "cached");

  // 2. freshness-0 (run_laytime) never reuses — the handler RUNS (and here
  // errors on the missing document), where a reuse would have short-circuited
  const { db: dbLay } = fakeSupabase({ stage_outcomes: [reuseRow] });
  const r2 = await runSourcingLoop(baseInput({
    db: dbLay,
    plan: plan([{ capability: "run_laytime", args: { sof_document_id: "11111111-1111-4111-8111-111111111111", terms: {}, cargo_qty_mt: 10000 }, why: null }]),
  }));
  assert.equal(r2.results[0].status, "error", "freshness 0: the handler ran instead of reusing");
  assert.notEqual(r2.results[0].status, "reused");

  // 3. a P&C thread never reuses (the boundary reuse must not bypass)
  const { db: dbPriv } = fakeSupabase({ stage_outcomes: [reuseRow] });
  const r3 = await runSourcingLoop(baseInput({ db: dbPriv, threadIsPrivate: true, plan: plan([dist("NLRTM", "BRSSZ")]) }));
  assert.notEqual(r3.results[0].status, "reused");
});

test("clarify wins over calls — injected violation drops calls with a note, never throws", async () => {
  const r = await runSourcingLoop(baseInput({
    plan: plan([dist("NLRTM", "BRSSZ")], { clarify: "which vessel do you mean?" }),
  }));
  assert.equal(r.clarify, "which vessel do you mean?");
  assert.equal(r.results.length, 0);
  assert.ok(r.warnings.some((w) => w.includes("clarify-XOR")));
});

test("the context_pack carries every field with its status and gaps, and the plan persists first", async () => {
  const { db, writes } = fakeSupabase({});
  await runSourcingLoop(baseInput({
    db,
    plan: plan([dist("NLRTM", "BRSSZ"), { capability: "unknown_thing", args: {}, why: null }]),
  }));
  const outcomes = writes.filter((w) => w.table === "stage_outcomes");
  assert.equal((outcomes[0].row as { kind: string }).kind, "retrieval_plan", "the plan persists FIRST — it is citable");
  const pack = outcomes.find((w) => (w.row as { kind: string }).kind === "context_pack");
  assert.ok(pack, "context_pack persisted");
  const payload = pack!.row as { payload: { fields: { capability: string; status: string }[]; gaps: string[] } };
  assert.equal(payload.payload.fields.length, 2);
  assert.ok(payload.payload.gaps.some((g) => g.includes("unknown_thing")), "the dropped capability is a declared gap field");
});

test("the wall-clock budget degrades a hung capability loudly (injected small timeout)", async () => {
  // a self-returning proxy whose every awaited chain hangs 200ms — the
  // runner's 20ms race must fire long before the handler's db call returns
  const slow: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop === "then") return (resolve: (v: unknown) => void) => setTimeout(() => resolve({ data: [], error: null }), 200);
      return () => slow;
    },
  });
  const r = await runSourcingLoop(baseInput({
    db: slow as SourcingLoopInput["db"],
    capabilityTimeoutMs: 20,
    plan: plan([{ capability: "insurance_read", args: {}, why: null }]),
  }));
  assert.equal(r.results[0].status, "error");
  assert.match(r.results[0].note!, /timed out at 0.02s/);
});

test("outcomeIds carries plan + pack + engine outcomes (the turn's citation set)", async () => {
  const r = await runSourcingLoop(baseInput({ plan: plan([dist("NLRTM", "BRSSZ")]) }));
  assert.equal(r.outcomeIds.length, 3); // plan + engine_run + context_pack
  assert.ok(r.planOutcomeId && r.outcomeIds.includes(r.planOutcomeId));
  const packId = r.contextPackOutcomeId;
  if (!packId) throw new Error("context pack expected for an executed call");
  assert.ok(r.outcomeIds.includes(packId));
});
