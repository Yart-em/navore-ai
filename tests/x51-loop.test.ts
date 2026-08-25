/**
 * X51 QA — the acceptance for "the loop IS the architecture".
 *
 * The loop's mechanics run through INJECTED ports (a scripted planner, a
 * scripted executor, an in-memory transcript), so every claim below is a
 * deterministic assertion about behaviour rather than a hope about a live
 * model. Where a point is about WIRING rather than behaviour, the pin reads
 * the source — the repo's established idiom for route/registry/migration
 * contracts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  runLoop, normalizeTurn, narrationOf, HOP_SAFETY_MS,
  type LoopEnginePorts, type LoopState, type PersistedStep,
} from "../lib/copilot/loop/engine";
import {
  budgetCheck, vendorCallEstimate, DEFAULT_LOOP_BUDGETS, COMPOSE_RESERVE_TOKENS, LOOP_RUNAWAY_STEPS,
} from "../lib/copilot/loop/budget";
import { suggestPattern, patternLibraryText, PATTERNS, LOOP_PATTERNS_VERSION, FORWARD_LAYCAN_DAYS } from "../lib/copilot/loop/patterns";
import { LOOP_TURN_SCHEMA, type LoopTurn } from "../lib/copilot/loop/types";
import { compareParity, rowToParity, type ParitySide } from "../lib/copilot/loop/parity";
import { WAKE_EVENTS } from "../lib/copilot/loop/wake";
import { getCapability, catalogText, CAPABILITY_REGISTRY } from "../lib/copilot/registry";

const migrationSrc = readFileSync(new URL("../supabase/migrations/0119_resolution_loops.sql", import.meta.url), "utf8");
const wakeSrc = readFileSync(new URL("../lib/copilot/loop/wake.ts", import.meta.url), "utf8");
const runSrc = readFileSync(new URL("../lib/copilot/loop/run.ts", import.meta.url), "utf8");
const seatSrc = readFileSync(new URL("../lib/copilot/loop/seat.ts", import.meta.url), "utf8");
const dispatchSrc = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
const vercelJson = readFileSync(new URL("../vercel.json", import.meta.url), "utf8");
const loopRunRoute = readFileSync(new URL("../app/api/workers/loop-run/route.ts", import.meta.url), "utf8");
const loopWakeRoute = readFileSync(new URL("../app/api/workers/loop-wake/route.ts", import.meta.url), "utf8");
const sweepRoute = readFileSync(new URL("../app/api/workers/ais-sweep/route.ts", import.meta.url), "utf8");
const laneRoute = readFileSync(new URL("../app/api/workers/tonnage-lane/route.ts", import.meta.url), "utf8");

/* ────────────────────────── harness ────────────────────────── */

function state(over: Partial<LoopState> = {}): LoopState {
  return {
    loop_id: "loop-1",
    seat: "charterer",
    goal: "find tonnage for 25,000 mt Black Sea wheat, laycan 12-17 Sep",
    pattern: null,
    step_n: 0,
    budgets: { ...DEFAULT_LOOP_BUDGETS },
    spent: { tokens: 0, vendor_calls: 0, started_at: "2026-08-15T09:00:00.000Z" },
    deadline_at: "2026-08-16T09:00:00.000Z",
    outcomes: [],
    narrations: [],
    ...over,
  };
}

/** A scripted seat: one turn per element, then it must not be asked again. */
function scriptedPlanner(turns: LoopTurn[], tokens = 1_000) {
  const seen: { step_n: number; outcomes: number; narrations: number }[] = [];
  const port: LoopEnginePorts["plan"] = async (input) => {
    seen.push({ step_n: input.step_n, outcomes: input.outcomes.length, narrations: input.narrations.length });
    const t = turns[seen.length - 1];
    assert.ok(t, `the planner was asked for turn ${seen.length}, which the script does not define`);
    return { turn: t, tokens };
  };
  return { port, seen };
}

function collector() {
  const steps: PersistedStep[] = [];
  const feed: { line: string; kind: string }[] = [];
  return {
    steps, feed,
    persist: async (s: PersistedStep) => { steps.push(s); },
    narrate: async (line: string, kind: string) => { feed.push({ line, kind }); },
  };
}

const NOW = new Date("2026-08-15T09:05:00.000Z");
const now = () => NOW;

/* ══════════════ X51.1 — CLOSE THE LOOP ══════════════ */

test("X51.1: the planner re-enters after EVERY outcome, with the accumulated context", async () => {
  const { port, seen } = scriptedPlanner([
    { narration: "reading the cone before buying geography", action: "call", reasoning: "cheapest test first",
      calls: [{ capability: "reachability_readout", args: {}, why: "bound the search", est_price: "free" }] },
    { narration: "cone is 1,100 nm and 40% swept — buying the working ring", action: "call", reasoning: "coverage gap",
      calls: [{ capability: "board_read", args: {}, why: "see what is held", est_price: "free" }] },
    { narration: "31 in band, 9 priced — that answers the desk", action: "compose", reasoning: "sufficient" },
  ]);
  const c = collector();
  const r = await runLoop(state(), {
    plan: port,
    execute: async (calls, stepN) => calls.map((call) => ({
      step_n: stepN, capability: call.capability, args: call.args,
      payload: { candidate_set: [{ name: "ALPHA" }] }, summary: `${call.capability} ran`, error: null,
      outcome_id: `o-${call.capability}`,
    })),
    persist: c.persist, narrate: c.narrate, now,
  });

  assert.equal(r.exit, "composed");
  // three planner turns — one per outcome, not one per batch
  assert.equal(seen.length, 3);
  // and each turn saw MORE than the last: the accumulated transcript
  assert.deepEqual(seen.map((s) => s.outcomes), [0, 1, 2]);
  assert.ok(seen[2].narrations > seen[1].narrations, "each turn sees the narrations before it");
});

test("X51.1: the plan is a HYPOTHESIS — the same instrument repeats with different args", async () => {
  const { port } = scriptedPlanner([
    { narration: "monitoring sweep of the working ring", action: "call", reasoning: "cheap first",
      calls: [{ capability: "commission_sweep", args: { mode: "monitoring" }, why: "ring", est_price: "~40 calls" }] },
    { narration: "the ring came back 13% covered — same instrument, census this time", action: "call", reasoning: "rework before substitution",
      calls: [{ capability: "commission_sweep", args: { mode: "census" }, why: "the ring was under-swept", est_price: "~200 calls" }] },
    { narration: "coverage 100% — composing", action: "compose", reasoning: "done" },
  ]);
  const executed: Record<string, unknown>[] = [];
  const c = collector();
  const r = await runLoop(state(), {
    plan: port,
    execute: async (calls, stepN) => calls.map((call) => {
      executed.push(call.args);
      return { step_n: stepN, capability: call.capability, args: call.args, payload: {}, summary: "swept", error: null, outcome_id: `o${executed.length}` };
    }),
    persist: c.persist, narrate: c.narrate, now,
  });
  assert.equal(r.exit, "composed");
  assert.deepEqual(executed, [{ mode: "monitoring" }, { mode: "census" }]);
});

test("X51.1: an instrument FAILURE is handed back to the seat, it does not kill the run", async () => {
  const { port, seen } = scriptedPlanner([
    { narration: "polling the twelve unsized hulls", action: "call", reasoning: "settle trim",
      calls: [{ capability: "ais_repoll", args: { imos: [1, 2] }, why: "trim", est_price: "1/hull" }] },
    { narration: "the vendor is dark — routing around it via the stored board", action: "call", reasoning: "substitute",
      calls: [{ capability: "board_read", args: {}, why: "fall back", est_price: "free" }] },
    { narration: "composing with the trim question named open", action: "compose", reasoning: "shortfall stated" },
  ]);
  const c = collector();
  let call = 0;
  const r = await runLoop(state(), {
    plan: port,
    execute: async (calls, stepN) => {
      call++;
      if (call === 1) throw new Error("vendor 503");
      return calls.map((x) => ({ step_n: stepN, capability: x.capability, args: x.args, payload: {}, summary: "ok", error: null, outcome_id: "o2" }));
    },
    persist: c.persist, narrate: c.narrate, now,
  });
  assert.equal(r.exit, "composed");
  assert.equal(seen.length, 3, "the seat kept deciding after the failure");
  const errStep = c.steps.find((s) => s.kind === "error");
  assert.ok(errStep && /vendor 503/.test(errStep.narration), "the failure narrated");
  assert.ok(c.feed.some((f) => /vendor 503/.test(f.line)), "and reached the desk feed");
});

test("X51.1: bounds are BUDGETS — the token ceiling parks visibly for desk approval", async () => {
  const { port } = scriptedPlanner([{ narration: "should never run", action: "compose", reasoning: "x" }]);
  const c = collector();
  const r = await runLoop(
    state({ spent: { tokens: DEFAULT_LOOP_BUDGETS.tokens - COMPOSE_RESERVE_TOKENS, vendor_calls: 0, started_at: "2026-08-15T09:00:00.000Z" } }),
    { plan: port, execute: async () => [], persist: c.persist, narrate: c.narrate, now },
  );
  assert.equal(r.exit, "budget_parked");
  assert.equal(r.wake?.event, "desk_raise", "a spent ceiling parks for the desk, it does not fail the run");
  assert.match(r.exitNote, /token budget reached/);
  assert.equal(c.steps.at(-1)?.kind, "budget");
});

test("X51.1: the vendor ceiling is checked BEFORE the spend, never after it", async () => {
  const { port } = scriptedPlanner([
    { narration: "census of the whole cone", action: "call", reasoning: "wide",
      calls: [{ capability: "commission_sweep", args: { mode: "census" }, why: "cone", est_price: "~200" }] },
  ]);
  const c = collector();
  let executed = false;
  const r = await runLoop(
    state({ budgets: { ...DEFAULT_LOOP_BUDGETS, vendor_calls: 50 } }),
    {
      plan: port,
      execute: async () => { executed = true; return []; },
      persist: c.persist, narrate: c.narrate, now,
    },
  );
  assert.equal(r.exit, "budget_parked");
  assert.equal(executed, false, "the ceiling bound BEFORE the vendor was called");
  assert.match(r.exitNote, /vendor ceiling would be breached/);
});

test("X51.1: the runaway backstop is a bug-stop, not the bound — and it stops VISIBLY", () => {
  const v = budgetCheck({
    budgets: DEFAULT_LOOP_BUDGETS,
    spent: { tokens: 0, vendor_calls: 0, started_at: NOW.toISOString() },
    now: NOW, deadline_at: "2026-08-16T09:00:00.000Z", step_n: LOOP_RUNAWAY_STEPS,
  });
  assert.equal(v.ok, false);
  assert.equal(v.kind, "runaway");
  assert.match(v.note, /oscillation/);
});

test("X51.1: every step persists BEFORE the next one starts — the run is resumable", async () => {
  const order: string[] = [];
  const { port } = scriptedPlanner([
    { narration: "one", action: "call", reasoning: "x", calls: [{ capability: "board_read", args: {}, why: "y", est_price: "free" }] },
    { narration: "two", action: "compose", reasoning: "x" },
  ]);
  await runLoop(state(), {
    plan: async (i) => { order.push(`plan:${i.step_n}`); return port(i); },
    execute: async (calls, stepN) => { order.push("execute"); return calls.map((c) => ({ step_n: stepN, capability: c.capability, args: {}, payload: {}, summary: "", error: null, outcome_id: "o" })); },
    persist: async (s) => { order.push(`persist:${s.kind}`); },
    now,
  });
  // the plan step is written before the instruments it commissioned run
  assert.ok(order.indexOf("persist:plan") < order.indexOf("execute"));
  // and the act step is written before the next plan turn
  assert.ok(order.indexOf("persist:act") < order.lastIndexOf("plan:3"));
});

test("X51.1: the hop ceiling returns control instead of starting work it cannot finish", async () => {
  const { port, seen } = scriptedPlanner([{ narration: "never asked", action: "compose", reasoning: "x" }]);
  const c = collector();
  const r = await runLoop(state(), {
    plan: port, execute: async () => [], persist: c.persist, now,
    hopDeadlineAt: NOW.getTime() + HOP_SAFETY_MS - 1_000,
  });
  assert.equal(r.exit, "hop");
  assert.equal(seen.length, 0, "no planner turn was started under the ceiling");
});

test("X51.1 resume: the step cursor and the spend come from the TRANSCRIPT, not the loop row", () => {
  const src = readFileSync(new URL("../lib/copilot/loop/state.ts", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("export async function resumeState"));
  assert.match(fn, /Math\.max\(maxStep, loop\.step_n\)/, "a hop that died mid-way left the row behind its own steps");
  assert.match(fn, /spentFromSteps/, "spend is summed from the steps that actually happened");
  assert.match(src, /wedged\s+\* forever|wedged/, "the reason the row cannot be trusted is written down");
});

test("X51.1 resume: a read-class payload survives the hop boundary on its own step row", async () => {
  const { port } = scriptedPlanner([
    { narration: "reading the board", action: "call", reasoning: "x",
      calls: [{ capability: "board_read", args: {}, why: "see", est_price: "free" }] },
    { narration: "composing", action: "compose", reasoning: "x" },
  ]);
  const c = collector();
  await runLoop(state(), {
    plan: port,
    // a read-class capability has NO stage outcome — outcome_id is synthetic
    execute: async (calls, stepN) => calls.map((call) => ({
      step_n: stepN, capability: call.capability, args: call.args,
      payload: { candidate_set: [{ name: "ALPHA" }] }, summary: "40 candidates", error: null,
      outcome_id: "board_read:unpersisted",
    })),
    persist: c.persist, now,
  });
  const act = c.steps.find((s) => s.kind === "act")!;
  assert.deepEqual((act.payload as { result?: unknown }).result, { candidate_set: [{ name: "ALPHA" }] },
    "without this the seat wakes holding narration about a board it can no longer see");
});

test("X51.1 resume: an oversized step payload keeps its SHAPE and says it was truncated", async () => {
  const { boundStepPayload, STEP_PAYLOAD_MAX_CHARS } = await import("../lib/copilot/loop/state");
  const big = { summary: "19k hulls", result: { rows: new Array(20_000).fill({ imo: 1234567, name: "SOME VESSEL" }) } };
  const bounded = boundStepPayload(big) as { result?: Record<string, unknown>; truncated?: boolean };
  assert.equal(bounded.truncated, true);
  assert.match(String(bounded.result?.rows), /20000 rows/);
  assert.ok(JSON.stringify(bounded).length < STEP_PAYLOAD_MAX_CHARS);
  const small = { summary: "s", result: { a: 1 } };
  assert.deepEqual(boundStepPayload(small), small, "a small payload rides whole");
});

/* ══════════════ X51.2 — DURABLE WAITING ══════════════ */

test("X51.2: a park carries its wake condition — timer or event — and keeps the context", async () => {
  const { port } = scriptedPlanner([
    { narration: "parking 40 min for the history walk", action: "park", reasoning: "slow",
      park: { wake_after_minutes: 40, why: "the 12-month history walk is running" } },
  ]);
  const c = collector();
  const r = await runLoop(state(), { plan: port, execute: async () => [], persist: c.persist, narrate: c.narrate, now });
  assert.equal(r.exit, "parked");
  assert.equal(r.wake?.after_minutes, 40);
  assert.match(c.steps.at(-1)!.narration, /parking/);
});

test("X51.2: a park with NO wake condition defaults to a timer and NAMES the defect", async () => {
  const { port } = scriptedPlanner([
    { narration: "waiting", action: "park", reasoning: "slow", park: { why: "something is running" } },
  ]);
  const c = collector();
  const r = await runLoop(state(), { plan: port, execute: async () => [], persist: c.persist, now });
  assert.equal(r.exit, "parked");
  assert.equal(r.wake?.after_minutes, 10);
  assert.match(r.wake!.why, /no wake condition was named/);
});

test("X51.2: the dispatcher flips the loop to running BEFORE firing — two passes cannot race one run", () => {
  const wakeFn = wakeSrc.slice(wakeSrc.indexOf("export async function wakeLoop"));
  assert.ok(wakeFn.indexOf('status: "running"') < wakeFn.indexOf("fireWorker"), "status flip precedes dispatch");
  assert.match(wakeFn, /parked[\s\S]*wake dispatch failed/, "a failed dispatch is put back, never lost");
});

test("X51.2: a wake ref is an id or it is refused — a filter expression is not a place for free text", () => {
  const fn = wakeSrc.slice(wakeSrc.indexOf("export async function eventWakes"));
  assert.match(fn, /\[A-Za-z0-9:_-\]\{1,200\}/, "the ref alphabet is enforced before it reaches the filter");
  assert.match(fn, /else if \(ref\) q = q\.is\("wake_ref", null\)/, "a malformed ref narrows, it never widens");
});

test("X51.4: the feed keeps the client's polling contract — it must stay LIVE while the run narrates", () => {
  const src = readFileSync(new URL("../lib/copilot/loop/narration.ts", import.meta.url), "utf8");
  // ThreadView polls while status==="running" AND started_at is inside 300 s.
  // A marker without started_at reads as resolved on the first poll, and the
  // whole run feed would render once and then sit still.
  assert.match(src, /started_at: at/, "every line re-stamps started_at");
  assert.match(src, /label: line\.slice/, "the client renders `label`");
  const client = readFileSync(new URL("../components/ThreadView.tsx", import.meta.url), "utf8");
  assert.match(client, /m\?\.status === "running" && m\.started_at/, "the contract this marker is written against");
});

test("X51.4: the feed's step number is the ENGINE's, so a hop boundary does not restart the count", () => {
  const src = readFileSync(new URL("../lib/copilot/loop/narration.ts", import.meta.url), "utf8");
  assert.match(src, /step = stepN \?\? step \+ 1/);
  const engineSrc = readFileSync(new URL("../lib/copilot/loop/engine.ts", import.meta.url), "utf8");
  assert.match(engineSrc, /ports\.narrate\(step\.narration, step\.kind, step\.step_n\)/);
});

test("X51.2: worker completions FIRE loop wakes — the sweep and the lane, on completion only", () => {
  assert.match(sweepRoute, /fireLoopWake\(WAKE_EVENTS\.sweep_complete/);
  assert.match(sweepRoute, /result\.remaining === 0/, "the sweep wakes only when the circle is complete");
  assert.match(laneRoute, /fireLoopWake\(WAKE_EVENTS\.board_ready/);
  assert.match(laneRoute, /stillRunning/, "the lane wakes only on a terminal board, never mid-phase");
  assert.ok(WAKE_EVENTS.desk_raise === "desk_raise");
});

/* ══════════════ X51.3 — THE PATTERN LIBRARY ══════════════ */

test("X51.3: a forward laycan geometries on the DISCHARGE basins, not the POL", () => {
  const shape = suggestPattern({ laycan_from: "2026-09-14", laycan_to: "2026-09-18", now: new Date("2026-08-15T00:00:00Z") });
  assert.equal(shape.suggested, "forward_laycan");
  assert.match(shape.basis, /hulls at the POL today are irrelevant/);
  const p = PATTERNS.find((x) => x.key === "forward_laycan")!;
  assert.match(p.geometry, /DISCHARGE/);
  assert.match(p.geometry, /free_at \+ ballast-time/);
});

test("X51.3: a prompt laycan stays on the POL isochrone", () => {
  const shape = suggestPattern({ laycan_from: "2026-08-20", laycan_to: "2026-08-24", now: new Date("2026-08-15T00:00:00Z") });
  assert.equal(shape.suggested, "spot");
  assert.ok(shape.days_to_laycan! <= FORWARD_LAYCAN_DAYS);
});

test("X51.3: an unparseable laycan does not silently pick a geometry", () => {
  const shape = suggestPattern({ laycan_from: null, laycan_to: null, now: new Date(), has_declared_opens: true });
  assert.equal(shape.suggested, "open_claims");
  assert.match(shape.basis, /must state the laycan/);
});

test("X51.3: every pattern names its instruments, its budget shape and its kill criteria", () => {
  for (const p of PATTERNS) {
    assert.ok(p.instruments.length > 0, `${p.key} names no instrument`);
    assert.ok(p.budget_shape.length > 20, `${p.key} has no budget shape`);
    assert.ok(p.kill_criteria.length > 20, `${p.key} has no kill criteria`);
    // every named instrument must be a REAL capability the loop can call
    for (const i of p.instruments) {
      const name = i.split(/[\s(]/)[0];
      assert.ok(getCapability(name), `${p.key} names "${name}", which is not in the registry`);
    }
  }
  const text = patternLibraryText();
  for (const p of PATTERNS) assert.ok(text.includes(p.key), `${p.key} missing from the skill text`);
  // X55.4 bumped the version with the text edit (the spot pattern's board_read
  // line now names the loop-driven phases) — the pin is that the version MOVES
  // with the text and carries the edit's item, not a frozen prefix.
  assert.match(LOOP_PATTERNS_VERSION, /^x\d+\.\d+-\d{4}-\d{2}-\d{2}$/, "the skill text is versioned like the prompts — item tag + date");
  assert.equal(LOOP_PATTERNS_VERSION, "x55.4-2026-08-24", "the version moved with the X55.4 text edit");
});

test("X51.3: the seat prompt carries the versioned pattern library and the standing broker frame", () => {
  assert.match(seatSrc, /patternLibraryText\(\)/);
  assert.match(seatSrc, /LOOP_PATTERNS_VERSION/);
  assert.match(seatSrc, /brokerFrame\(seat\)/);
});

/* ══════════════ X51.4 — THE NARRATION LINE ══════════════ */

test("X51.4: narration is REQUIRED by the schema and by the table", () => {
  assert.ok((LOOP_TURN_SCHEMA.schema.required as readonly string[]).includes("narration"));
  assert.match(migrationSrc, /narration\s+text not null/);
});

test("X51.4: a turn with no narration gets the engine's stand-in, never silence", () => {
  const line = narrationOf({ narration: "", action: "call", reasoning: "x" }, 7);
  assert.match(line, /step 7/);
  assert.match(line, /no narration line/);
});

test("X51.4: the feed carries one line per step, re-runs and errors included", async () => {
  const { port } = scriptedPlanner([
    { narration: "sweeping the Marmara circle", action: "call", reasoning: "geo",
      calls: [{ capability: "board_read", args: {}, why: "see", est_price: "free" }] },
    { narration: "re-running the same read with a wider limit", action: "call", reasoning: "rework",
      calls: [{ capability: "board_read", args: { limit: 60 }, why: "wider", est_price: "free" }] },
    { narration: "composing", action: "compose", reasoning: "done" },
  ]);
  const c = collector();
  let n = 0;
  await runLoop(state(), {
    plan: port,
    execute: async (calls, stepN) => calls.map((call) => {
      n++;
      return { step_n: stepN, capability: call.capability, args: call.args, payload: {}, summary: `read ${n}`, error: n === 1 ? "timed out" : null, outcome_id: `o${n}` };
    }),
    persist: c.persist, narrate: c.narrate, now,
  });
  // 3 plan turns + 2 instrument outcomes + 1 compose = 6 lines
  assert.equal(c.feed.length, 6);
  assert.ok(c.feed.some((f) => /timed out/.test(f.line)), "the error narrated");
  assert.ok(c.feed.some((f) => /re-running/.test(f.line)), "the re-run narrated");
  assert.ok(c.steps.every((s) => s.narration.trim().length > 0), "no step is silent");
});

/* ══════════════ X44.9 — SUFFICIENCY IS NOT SELF-CERTIFIED ══════════════ */

test("X44.9 in the loop: a compose claimed over a failing dimension is OVERRIDDEN into work", () => {
  const { turn, override } = normalizeTurn({
    narration: "board looks fine", action: "compose", reasoning: "enough",
    sufficiency: { count: { target: 10, held: 6, ok: true }, coverage: { windows_served: 1, unserved: ["16-20 Sep"], ok: false } },
    calls: [{ capability: "commission_sweep", args: {}, why: "serve the window", est_price: "~40" }],
  });
  assert.equal(turn.action, "call");
  assert.match(override!, /overridden/);
});

test("X44.9 in the loop: a plausibility miss names the instruments, not the market", () => {
  const { override } = normalizeTurn({
    narration: "six candidates", action: "compose", reasoning: "thin market",
    sufficiency: {
      count: { target: 5, held: 6, ok: true }, coverage: { windows_served: 1, unserved: [], ok: true },
      plausibility: { prior: 140, held: 6, ok: false, suspect_instrument: "sweep coverage" },
    },
  });
  assert.match(override!, /SUSPECT THE INSTRUMENTS, NOT THE MARKET/);
});

test("a compose with a shortfall and no further call SHIPS — it does not loop on itself", async () => {
  const { port, seen } = scriptedPlanner([
    { narration: "nothing left to buy", action: "compose", reasoning: "shortfall",
      sufficiency: { count: { target: 10, held: 3, ok: false }, coverage: { windows_served: 1, unserved: [], ok: true } } },
  ]);
  const c = collector();
  const r = await runLoop(state(), { plan: port, execute: async () => [], persist: c.persist, now });
  assert.equal(r.exit, "composed");
  assert.equal(seen.length, 1);
  assert.match(r.exitNote, /shortfall stated/);
});

test("a `call` action that names no instrument composes rather than turning on itself", async () => {
  const { port } = scriptedPlanner([{ narration: "more data please", action: "call", reasoning: "x", calls: [] }]);
  const c = collector();
  const r = await runLoop(state(), { plan: port, execute: async () => [], persist: c.persist, now });
  assert.equal(r.exit, "composed");
  assert.match(r.exitNote, /named no instrument/);
});

/* ══════════════ X51.5(a) — THE LANE STAGES AS INSTRUMENTS ══════════════ */

test("X51.5a: tce_rank, contact_lanes and compose_board are registered and catalogued", () => {
  for (const name of ["tce_rank", "contact_lanes", "compose_board"]) {
    const cap = getCapability(name);
    assert.ok(cap, `${name} is not in the registry — the seat cannot want what it cannot name (X14.1c)`);
    assert.ok(cap!.voi, `${name} carries no VoI metadata`);
    assert.ok(catalogText().includes(name), `${name} is not in the priced catalog the planner reads`);
  }
});

test("X51.5a: the money instruments import the engine — no second copy of a money rule", () => {
  const src = readFileSync(new URL("../lib/copilot/loop/instruments.ts", import.meta.url), "utf8");
  assert.match(src, /from "@\/lib\/engine\/matching\/tce"/);
  assert.match(src, /from "@\/lib\/engine\/voyage-v2\/engine"/);
  assert.match(src, /from "@\/lib\/engine\/matching\/lanes"/, "contact lanes go through the X48 resolver");
  assert.ok(!/be_freight\s*=\s*[^;]*\*/.test(src), "no arithmetic stands in for the engine");
});

test("X51.5a: an unreachable hull is a fact on the board, never a silent drop", () => {
  const src = readFileSync(new URL("../lib/copilot/loop/instruments.ts", import.meta.url), "utf8");
  assert.match(src, /enrich_proposal/);
  assert.match(src, /never as silence|rather than being quietly excluded|never dropped/);
});

test("the board is DELIVERED to the thread, not left on a progress surface", async () => {
  const { renderBoardMessage } = await import("../lib/copilot/loop/run");
  const md = renderBoardMessage(
    {
      candidate_set: [
        { name: "ALPHA", dwt: 57000, free_at: "2026-09-11", be_freight_usd_mt: 24.4, reachable: true, lane_status: "direct", named_human: "N. Petrou" },
        { name: "BETA", dwt: 63000, eta_date: "2026-09-13", be_freight_usd_mt: null, reachable: false },
      ],
      counters: { on_board: 2, priced: 1, needs_enrichment: 1, unresolved_inputs: 0 },
    },
    { exit: "composed", exitNote: "", wake: null, steps: [], state: state({ step_n: 9, pattern: "forward_laycan", spent: { tokens: 41_000, vendor_calls: 12, started_at: "x" } }) },
  );
  assert.match(md, /ALPHA/);
  assert.match(md, /\$24\.4\/mt/);
  assert.match(md, /unpriced/, "an unpriced hull is ON the board, marked");
  assert.match(md, /no lane — enrich proposed/);
  assert.match(md, /forward_laycan/);
  assert.match(md, /12 vendor call/, "what it cost rides with the answer");
  assert.match(runSrc, /appendMessage\(db, \{/, "the board lands in the thread as a message");
});

test("a FAILED run lands in the thread — three live runs died with an empty thread (2026-08-18)", async () => {
  const { failureMessage } = await import("../lib/copilot/loop/run");
  // the exact live note: OpenRouter had no credits, the seat could not think,
  // and the desk saw nothing at all because nothing was ever appended
  const credits = failureMessage(
    'planner turn failed at step 1: backbone ladder exhausted — attempt 1 (moonshotai/kimi-k3): OpenRouter 402: {"error":{"message":"Insufficient credits.',
    1,
  );
  assert.match(credits, /out of credits/);
  assert.match(credits, /Nothing was searched and nothing was bought/);
  assert.match(credits, /Top up the OpenRouter balance/);
  assert.match(credits, /step 1/);
  const timeout = failureMessage("planner turn failed at step 1: The operation was aborted due to timeout", 1);
  assert.match(timeout, /timed out/);
  assert.match(timeout, /No geography was bought/);
  const unknown = failureMessage("something nobody has seen before", 4);
  assert.match(unknown, /persisted and citable/);
  // the wiring: the failed branch appends, it does not only write a marker
  assert.match(runSrc, /case "failed": \{[\s\S]{0,700}appendMessage\(db, \{/, "the failure must land in the thread");
  assert.match(runSrc, /A FAILURE MUST LAND IN THE THREAD/);
  const ui = readFileSync(new URL("../components/ThreadView.tsx", import.meta.url), "utf8");
  assert.match(ui, /marker\?\.status === "failed"/, "and the client must render a failed marker rather than nothing");
});

test("an empty board is a FINDING, not a blank answer", async () => {
  const { renderBoardMessage } = await import("../lib/copilot/loop/run");
  const md = renderBoardMessage({ candidate_set: [], counters: {} },
    { exit: "composed", exitNote: "", wake: null, steps: [], state: state() });
  assert.match(md, /That is a finding, not an answer/);
  assert.match(md, /which instrument came back empty/);
});

/* ══════════════ X51.5(b) — DISPATCH ══════════════ */

test("X51.5b: register_order dispatches a loop by default, with the switch and the prerequisite explicit", () => {
  // 2026-08-16: the gate inverted — Artem made the loop the desk's resolution
  // path, so registration dispatches one unless the desk turns it off.
  assert.match(dispatchSrc, /loopDefaultEnabled\(\)/, "one switch for registration and the UI — the desk cannot be half-cut-over");
  assert.match(dispatchSrc, /startResolutionLoop/);
  assert.match(dispatchSrc, /needsClarification\.length === 0/, "X47.E1 stays the prerequisite — an unparsed registration has nothing to resolve");
  for (const action of ["resolve_loop", "loop_status", "loop_wake"]) {
    assert.ok(dispatchSrc.includes(`case "${action}"`), `${action} is not dispatchable`);
  }
});

test("X51.5b: the loop worker is a self-chaining hop, secret-gated, with the wake cron registered", () => {
  assert.match(loopRunRoute, /x-ingest-secret/);
  // X55.4: 800 s — the loop now awaits a lane phase end-to-end inside a hop
  // (the chain relay is retired), so the 300 s ceiling would kill every
  // phase-drive hop mid-await. LOOP_HOP_MS keeps the margin below it.
  assert.match(loopRunRoute, /maxDuration = 800/);
  assert.match(runSrc, /hopDeadlineAt/, "the hop ceiling returns control to the worker");
  assert.match(runSrc, /fireWorker\([\s\S]*loop-run/, "and it re-fires itself");
  assert.match(loopWakeRoute, /CRON_SECRET/);
  assert.match(vercelJson, /"\/api\/workers\/loop-wake"/);
});

test("X51.5b: everything the seat commissions goes through the SAME validated runner path", () => {
  assert.match(runSrc, /executeCapabilityCall/);
  assert.match(runSrc, /cap\.input\.safeParse/, "the registry's own zod schema validates the seat's args");
  assert.match(runSrc, /argRejectionNote/, "a rejection TEACHES, so the next turn can correct");
  assert.match(runSrc, /unknown capability/);
});

/* ══════════════ X51.5(b) — THE LOOP AS THE DEFAULT PATH (2026-08-16) ══════════════ */

const entryOf = async (message: string, orderLinked = true) => {
  const { loopEntryVerdict } = await import("../lib/copilot/loop/entry");
  return loopEntryVerdict({ message, linkedRefs: orderLinked ? { cargo_order_id: "11111111-1111-4111-8111-111111111111" } : null });
};

test("default path: a tonnage resolution against a linked order goes to the LOOP", async () => {
  for (const ask of [
    "find me vessels for this cargo",
    "who can lift this stem out of Novorossiysk",
    "what ships can cover this",
    "resolve this order",
    "candidates for this cargo please",
  ]) {
    assert.equal((await entryOf(ask)).loop, true, `"${ask}" should resolve through the loop`);
  }
});

test("default path: one-shot reads KEEP the chain — a router that guesses is worse than the degrade", async () => {
  for (const ask of [
    "estimate this voyage",
    "who owns MV ALPHA",
    "calculate laytime on the Tuapse fixture",
    "draft an email to the owners",
    "what's the market doing in the Black Sea",
  ]) {
    assert.equal((await entryOf(ask)).loop, false, `"${ask}" is not a resolution — the chain answers it in a hop`);
  }
});

test("default path: no linked cargo order means no loop — it would have nothing to resolve", async () => {
  const v = await entryOf("find me vessels for this cargo", false);
  assert.equal(v.loop, false);
  assert.match(v.reason, /not linked to a cargo order/);
});

test("default path: X51_LOOP_DEFAULT=0 is an emergency brake on auto-entry — X55.4: there is no chain to revert to", async () => {
  const prev = process.env.X51_LOOP_DEFAULT;
  process.env.X51_LOOP_DEFAULT = "0";
  try {
    const v = await entryOf("find me vessels for this cargo");
    assert.equal(v.loop, false);
    assert.match(v.reason, /X51_LOOP_DEFAULT=0/);
    assert.match(v.reason, /no chain to revert to/, "the switch is named honestly — auto-entry off, never a cutover reversal (X55.4)");
  } finally {
    if (prev === undefined) delete process.env.X51_LOOP_DEFAULT; else process.env.X51_LOOP_DEFAULT = prev;
  }
});

test("default path: X55.4 — the chain is RETIRED as the resolution path; the loop never loses the ask", () => {
  const chainSrc = readFileSync(new URL("../lib/chat/chain.ts", import.meta.url), "utf8");
  assert.match(chainSrc, /loopEntryVerdict\(\{/, "the plan hop asks whether this ask is a resolution");
  assert.ok(chainSrc.indexOf("loopEntryVerdict({") < chainSrc.indexOf("const attempt = body.plan_attempts + 1"),
    "the handoff happens BEFORE the planner is paid for a plan the loop would re-derive");
  // the retired-state contract: a resolution ask NEVER continues to the chain
  // planner — the chain cannot produce a board (the lane relay is gone), so
  // "answered from the chain" would be the dishonest outcome
  assert.ok(!chainSrc.includes("falling back to the X44 chain"), "no chain fallback survives for a resolution ask (X55.4)");
  assert.ok(chainSrc.includes("queued for the wake dispatcher"),
    "a created-but-undispatched loop parks on the wake cron's timer and the turn ends honestly — the ask is never lost");
  assert.ok(chainSrc.includes("the chain is retired as a resolution path (X55.4)"),
    "a loop that cannot even be created fails the turn VISIBLY, re-askable — never silently served by the retired path");
  // registration uses the SAME switch, so the desk cannot be half-cut-over
  assert.match(dispatchSrc, /loopDefaultEnabled\(\) && needsClarification\.length === 0/);
});

test("X51.4: the UI renders the run feed, and a PARKED run does not look like a dead one", () => {
  const ui = readFileSync(new URL("../components/ThreadView.tsx", import.meta.url), "utf8");
  assert.match(ui, /marker\?\.status === "parked"/, "parked is rendered — parking is correct behaviour on slow work");
  assert.match(ui, /this resolution parked on slow work and resumes itself/);
  assert.match(ui, /feed\.slice\(-6\)/, "the running feed shows the broker lines");
  assert.match(ui, /feed\?: \{ step: number; kind: string; line: string; at: string \}\[\]/, "the marker's feed is typed on the client");
});

test("X51.2/51.4: the desk keeps polling while a run is PARKED — a wake must reach the screen", () => {
  const ui = readFileSync(new URL("../components/ThreadView.tsx", import.meta.url), "utf8");
  assert.match(ui, /m\?\.status === "parked"[\s\S]{0,600}setTimeout\(pull, 30_000\)/,
    "a parked run wakes on its own; without a slow poll the feed freezes at the park and every step " +
    "after the wake reaches the database but never the desk");
  // and the running cadence is unchanged — a working turn still updates fast
  assert.match(ui, /setTimeout\(pull, 4000\)/);
});

/* ══════════════ X51.6 — THE RESOLUTION SEAT PROMPT v3 (2026-08-16) ══════════════ */

/** The 2026-08-16 field case, verbatim — the acceptance this item is written against. */
const CORN_ASK =
  "1/ pmx Brz corn, POL 1sp/1sb Sts/Tub/Pgua/Sfco sellers optn, POD BIK Iran, 2H Sept, 8k pwwd shex";

test("X51.6 acceptance: the corn ask is taken by the loop — it does NOT need a registered order first", async () => {
  const { loopEntryVerdict } = await import("../lib/copilot/loop/entry");
  const v = loopEntryVerdict({ message: CORN_ASK, linkedRefs: null });
  assert.equal(v.loop, true, "the pasted order IS the ask — 'confirm and register' is a failed run by definition");
  assert.match(v.reason, /registers it itself/);
});

test("X51.6: order-detection is conservative — chatter does not register an order", async () => {
  const { looksLikeAnOrder } = await import("../lib/copilot/loop/entry");
  assert.equal(looksLikeAnOrder(CORN_ASK), true);
  for (const notAnOrder of [
    "what's the market doing on panamaxes",
    "any corn moving out of Brazil these days",
    "2H Sept is looking tight",
    "thanks, noted",
  ]) {
    assert.equal(looksLikeAnOrder(notAnOrder), false, `"${notAnOrder}" must not trigger a registration`);
  }
});

test("X51.6: the band table resolves the size word — pmx is not a question", async () => {
  const { bandFor } = await import("../lib/copilot/loop/reference");
  const pmx = bandFor("pmx");
  assert.ok(pmx, "pmx must resolve — it is the discovery filter for the corn ask");
  assert.equal(pmx!.label, "panamax");
  assert.ok(pmx!.min_dwt >= 60_000 && pmx!.max_dwt <= 85_000);
  assert.equal(bandFor("smx")!.label, "supramax");
  assert.equal(bandFor("kmx")!.label, "kamsarmax");
  assert.equal(bandFor("not-a-band"), null, "an unknown word resolves to nothing rather than a guess");
});

test("X51.6: the stowage table resolves the cargo — corn stows ~48-50", async () => {
  const { stowageFor } = await import("../lib/copilot/loop/reference");
  const corn = stowageFor("Brz corn");
  assert.ok(corn);
  assert.ok(corn!.row.sf_min >= 48 && corn!.row.sf_max <= 50, "corn ~48-50 cuft/mt (X51.6)");
  assert.ok(corn!.sf >= 48 && corn!.sf <= 50);
  // longest-match: "sunflower meal" must not resolve as "sunflower seed"
  assert.equal(stowageFor("sunflower meal")!.row.label, "sunflower / soya meal");
  assert.equal(stowageFor("unobtainium"), null);
});

test("X51.6: the seat prompt carries act-first, the field split, the portraits and the spend policy", async () => {
  const { loopSystemPrompt, RESOLUTION_SEAT_PROMPT_VERSION } = await import("../lib/copilot/loop/seat");
  const p = loopSystemPrompt("charterer", "resolve the corn stem");
  assert.match(RESOLUTION_SEAT_PROMPT_VERSION, /^v3-x51\.6-/);
  assert.match(p, /ACT FIRST, ASK BY EXCEPTION/);
  assert.match(p, /Never hand the desk a to-do/);
  assert.match(p, /DISCOVERY fields[\s\S]{0,400}CP-ECONOMICS fields/, "the two-way field split");
  assert.match(p, /never block discovery/);
  assert.match(p, /DIRECT BALLASTERS[\s\S]{0,900}DISCHARGE-THEN-BALLAST[\s\S]{0,900}NEAR WITH SLACK/, "the three portraits, in order");
  assert.match(p, /interim-fixture risk/);
  assert.match(p, /portrait-3 hulls found idle today are NOISE/i);
  assert.match(p, /sellers'\/buyers' option of ports is a RANGE/);
  assert.match(p, /Datalastic is free in money/);
  assert.match(p, /never fired speculatively/);
  assert.match(p, /Draft is ECONOMICS, not a gate/);
  assert.match(p, /fetch by TYPE, never by name/);
  assert.match(p, /ONE approach per group per order/);
  // the reference blocks are INJECTED, not described
  assert.match(p, /pmx \/ panamax → panamax/);
  assert.match(p, /corn \/ maize → 48–50/);
});

test("X51.6: the ORDER block computes the time remaining — no threshold is hardcoded in the text", async () => {
  const { orderBlockText, loopSystemPrompt } = await import("../lib/copilot/loop/seat");
  const now = new Date("2026-08-16T09:00:00Z");
  const block = orderBlockText(
    { laycan_from: "2026-09-16", laycan_to: "2026-09-30", stem_qty: 66000, load_port: "BRSSZ", disch_port: "IRBIK", terms: { cargo: "corn" } },
    now,
  );
  assert.match(block, /TODAY: 2026-08-16/);
  assert.match(block, /31 day\(s\) to the window opening, 45 to the cancelling/);
  assert.match(block, /a far window makes hulls idle at the load port today NOISE/);
  // X51.6: "no hardcoded thresholds — all timing derives from the order's own
  // dates". The prompt must not tell the seat that a laycan is far at N days;
  // the ORDER block above supplies the number and the trade supplies the
  // comparison. (X42.4's "last date + 3 days" is a stated position-validity
  // doctrine with a rule id, not a laycan threshold — it stays.)
  const p = loopSystemPrompt("charterer", "x");
  const dayThresholds = (p.match(/\b\d+\s*days?\b/g) ?? []).filter((m) => !/3 days/.test(m));
  assert.deepEqual(dayThresholds, [], `the prompt still hardcodes a laycan threshold: ${dayThresholds.join(", ")}`);
});

test("X51.6: with NO order registered, the block tells the seat to register — not to ask", async () => {
  const { orderBlockText } = await import("../lib/copilot/loop/seat");
  const block = orderBlockText(null, new Date("2026-08-16T09:00:00Z"));
  assert.match(block, /NO ORDER IS REGISTERED YET/);
  assert.match(block, /register it yourself/);
  assert.match(block, /Do not ask the desk to confirm before you search/);
});

test("X51.6 team task 2: register_order and enrich_contacts exist as instruments", () => {
  const reg = getCapability("register_order");
  assert.ok(reg, "the seat cannot act first on an instrument it does not have");
  assert.match(reg!.description, /act first/i);
  assert.equal(reg!.freshnessHours, 0, "registering twice is a new order, never a reused outcome");
  const enrich = getCapability("enrich_contacts");
  assert.ok(enrich);
  assert.match(enrich!.description, /REAL MONEY/);
  assert.match(enrich!.description, /PARK/, "async → wake, never a block");
  assert.equal(enrich!.voi?.cost, "priced", "the one instrument in the loop that spends actual money");
});

test("X51.6: register_order is an ADAPTER over the MCP action — no second registration path", () => {
  const src = readFileSync(new URL("../lib/copilot/loop/instruments.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf("const register_order"), src.indexOf("const enrich_contacts"));
  assert.match(block, /runMcpAction/, "port resolution, laycan inference, the reach circle and the sweep all live there");
  assert.ok(!/matchPortCode|inferLaycan|ensureReachRadius/.test(block), "a second registration path would drift from the first");
});

test("X51.6 team task 1: prices are TIME-framed, and the throughput budget survives the reframing", async () => {
  const { INSTRUMENT_PRICES } = await import("../lib/copilot/instruments");
  assert.match(INSTRUMENT_PRICES.commission_sweep, /free in money/i);
  assert.match(INSTRUMENT_PRICES.commission_sweep, /MINUTES/);
  assert.match(INSTRUMENT_PRICES.vessel_history_window, /SLOWEST/);
  assert.match(INSTRUMENT_PRICES.board_read, /instant/);
  // THE REGRESSION GUARD: repricing AIS to "free in money" must not stop the
  // vendor-throughput budget from counting it. The budget and the money tag
  // answer different questions and must not share a source.
  assert.ok(vendorCallEstimate({ capability: "commission_sweep", args: { mode: "census" }, why: "", est_price: "" }) > 100);
  assert.ok(vendorCallEstimate({ capability: "vessel_history_window", args: { months: 12 }, why: "", est_price: "" }) === 12);
  assert.ok(vendorCallEstimate({ capability: "enrich_contacts", args: { company_ids: ["a", "b", "c"] }, why: "", est_price: "" }) === 3);
});

test("X51.6 team task 2: the spend meter is a dashboard, time first", async () => {
  const { spendMeter } = await import("../lib/copilot/loop/budget");
  const m = spendMeter(
    { tokens: 600_000, vendor_calls: 400, wall_clock_ms: 6 * 3600_000 },
    { tokens: 41_000, vendor_calls: 12, started_at: "2026-08-16T09:00:00.000Z" },
    new Date("2026-08-16T09:30:00.000Z"),
  );
  assert.match(m, /vendor throughput: 12\/400/);
  assert.match(m, /priced in MINUTES/);
  assert.match(m, /wall clock: 30 min of 360 min/);
  assert.match(m, /tokens: 41,000\/600,000/);
  assert.match(m, /PARKS this run for the desk's approval; it never fails it/);
  // time is listed before money — the scarce resource leads the dashboard
  const lines = m.split("\n");
  assert.ok(
    lines.findIndex((l) => l.includes("vendor throughput")) < lines.findIndex((l) => l.trim().startsWith("· tokens")),
    "the throughput line must come before the token line",
  );
});

/* ══════════════ X51.5(c) — THE PARITY GATE ══════════════ */

const golden = [{ imo: 1, name: "ALPHA" }, { imo: 2, name: "BETA" }, { imo: 3, name: "GAMMA" }];
const side = (label: string, rows: { imo: number; name: string; reachable?: boolean; willingness?: string | null }[]): ParitySide => ({
  label,
  rows: rows.map((r) => ({ imo: r.imo, name: r.name, reachable: r.reachable ?? false, willingness: r.willingness ?? null, be_freight_usd_mt: null })),
});

test("X51.5c: parity means met-or-beaten on EVERY axis", () => {
  const r = compareParity(
    golden,
    side("chain", [{ imo: 1, name: "ALPHA", reachable: true, willingness: "proven" }, { imo: 2, name: "BETA" }]),
    side("loop", [
      { imo: 1, name: "ALPHA", reachable: true, willingness: "proven" },
      { imo: 2, name: "BETA", reachable: true, willingness: "unproven" },
      { imo: 3, name: "GAMMA", reachable: true, willingness: "inherited" },
    ]),
  );
  assert.equal(r.passed, true);
  assert.match(r.verdict, /PARITY MET/);
  assert.deepEqual(r.loop_only.map((x) => x.name), ["GAMMA"]);
});

test("X51.5c: recall gained by NOT running the gate does not pass — X55.4: a finding, never a rollback switch", () => {
  const r = compareParity(
    golden,
    side("chain", [{ imo: 1, name: "ALPHA", reachable: true, willingness: "proven" }, { imo: 2, name: "BETA", reachable: true, willingness: "proven" }]),
    side("loop", [
      { imo: 1, name: "ALPHA", reachable: true }, { imo: 2, name: "BETA", reachable: true }, { imo: 3, name: "GAMMA", reachable: true },
    ]),
  );
  assert.equal(r.passed, false);
  assert.match(r.verdict, /willingness/);
  // X55.4 re-pinned: the chain is RETIRED — a NOT-MET verdict is the recorded
  // finding the desk reads (the regressed axes and the hull names), never a
  // switch that revives the chain.
  assert.match(r.verdict, /MEASUREMENT, not a rollback switch/);
  assert.match(r.verdict, /the finding the desk reads/);
  assert.ok(!/chain STAYS the resolution path/.test(r.verdict), "the gate-era rollback text is dead with the chain");
});

test("X51.5c: equal counts over DIFFERENT hulls is reported, not hidden", () => {
  const r = compareParity(
    golden,
    side("chain", [{ imo: 1, name: "ALPHA" }, { imo: 2, name: "BETA" }]),
    side("loop", [{ imo: 1, name: "ALPHA" }, { imo: 3, name: "GAMMA" }]),
  );
  assert.equal(r.passed, true);
  assert.deepEqual(r.chain_only.map((x) => x.name), ["BETA"]);
  assert.match(r.verdict, /parity on counts is not parity on hulls/);
});

test("X51.5c: a lane row maps to the parity shape — an enrichment-queued hull is NOT reachable", () => {
  assert.equal(rowToParity({ imo: 9, name: "X", enrichment: { lane_status: "enrichment-queued" } }).reachable, false);
  assert.equal(rowToParity({ imo: 9, name: "X", enrichment: { lane_status: "direct" } }).reachable, true);
  assert.equal(rowToParity({ imo: 9, name: "X", enrichment: null }).reachable, false);
});

/* ══════════════ SCHEMA + PRICING PINS ══════════════ */

test("the migration holds the loop's durable state, its resume constraint and its RLS", () => {
  assert.match(migrationSrc, /create table if not exists resolution_loops/);
  assert.match(migrationSrc, /create table if not exists loop_steps/);
  assert.match(migrationSrc, /unique \(loop_id, step_n\)/, "the sequential-resume constraint");
  assert.match(migrationSrc, /wake_at/);
  assert.match(migrationSrc, /wake_event/);
  assert.match(migrationSrc, /tenant_isolation on resolution_loops/);
  assert.match(migrationSrc, /tenant_isolation on loop_steps/);
  assert.match(migrationSrc, /revoke insert, update, delete on resolution_loops/);
});

test("the migration RESTORES file_ingest, which 0097 silently dropped from the kind check", () => {
  assert.match(migrationSrc, /'file_ingest'/);
  for (const kind of ["retrieval_plan", "context_pack", "engine_run", "candidate_set", "turn_usage", "sufficiency_verdict", "behavior_verdict", "stated_goal"]) {
    assert.ok(migrationSrc.includes(`'${kind}'`), `${kind} was dropped from the restored constraint`);
  }
});

test("vendor estimates over-count rather than under-count — a budget that does not bind is not a budget", () => {
  assert.equal(vendorCallEstimate({ capability: "ais_repoll", args: { imos: [1, 2, 3] }, why: "", est_price: "" }), 3);
  assert.equal(vendorCallEstimate({ capability: "vessel_history_window", args: { months: 12 }, why: "", est_price: "" }), 12);
  assert.equal(vendorCallEstimate({ capability: "board_read", args: {}, why: "", est_price: "" }), 0, "a free read costs no vendor call");
  assert.ok(
    vendorCallEstimate({ capability: "commission_sweep", args: { mode: "census" }, why: "", est_price: "" }) >
    vendorCallEstimate({ capability: "commission_sweep", args: { mode: "monitoring" }, why: "", est_price: "" }),
  );
  const gate = vendorCallEstimate({ capability: "run_risk_gate", args: { candidates: new Array(30).fill({}), window_months: 12 }, why: "", est_price: "" });
  assert.ok(gate >= 200, "the most expensive instrument in the flow is priced like it");
});

test("the loop's own instruments are free — the seat must be able to think without spending", () => {
  for (const name of ["tce_rank", "contact_lanes", "compose_board", "board_read", "market_density"]) {
    const cap = CAPABILITY_REGISTRY.find((c) => c.name === name)!;
    assert.equal(cap.voi?.cost, "free", `${name} should cost nothing to call`);
    assert.equal(vendorCallEstimate({ capability: name, args: {}, why: "", est_price: "" }), 0);
  }
});
