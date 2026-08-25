/**
 * X55.4 — THE LOOP RETIRES THE CHAIN (X51 wins; one resolve path, X47.E0).
 *
 * The X44 chain's ORCHESTRATION is retired: the lane's phases no longer
 * self-dispatch (the start→enrich→price relay and the enrich/price slice
 * self-chains are gone), the chain-watch resurrection cron is deleted, and
 * the chat turn's resolution fallthrough re-points to the loop. The lane's
 * deterministic instruments (sweep, enrich, price, the slice mechanics) are
 * UNTOUCHED — the resolution loop drives them as instrument executions, one
 * phase per call, each non-terminal answer carrying the `next` call spec.
 *
 * What is pinned here:
 *   1. ENTRY — every resolution ask enters the loop (the narrow phrases AND
 *      the broadened real shapes); the precise non-resolution classes don't;
 *   2. THE RETIREMENT — no self-relay survives in lane-run.ts; the response
 *      carries the drive-forward state; chain-watch is out of vercel.json
 *      and the anomalies registry, declared in UNSCHEDULED_WORKERS (the
 *      X55.2/X55.6 precedent); a direct desk trigger maps to a LOOP run;
 *   3. THE FALLTHROUGH — a resolution ask at the chat plan hop dispatches a
 *      loop run (behavioral, stubbed dispatch, asserted), and a dispatch
 *      failure parks the loop on the wake timer rather than resolving on
 *      the retired chain;
 *   4. NEVER LOSES A LANE — the synchronous phase-drive sizing, the lane's
 *      `next` contract, and the wake sweep's stalled-running resurrection
 *      (the chain-watch job, moved) are pinned behavioral and source;
 *   5. PARITY AS MEASUREMENT — the golden run is a recorded artifact
 *      (tools/eval/runs + the audit log), never a gate;
 *   6. MAX_REPLANS — the chain-era constant is dead; the boundary is named.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { loopEntryVerdict } from "../lib/copilot/loop/entry";
import { compareParity, recordParityReport, type ParitySide } from "../lib/copilot/loop/parity";
import { staleRunningDue, runWakeSweep, STALE_RUNNING_MS } from "../lib/copilot/loop/wake";
import { LOOP_HOP_MS } from "../lib/copilot/loop/run";
import { LANE_PHASE_SYNC_MS } from "../lib/copilot/registry";
import { runChainHop } from "../lib/chat/chain";
import { runMcpAction } from "../lib/mcp/dispatch";
import { fakeSupabase, type FakeRows } from "./fake-supabase";
import type { SupabaseClient } from "@supabase/supabase-js";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

const laneSrc = read("../lib/engine/matching/lane-run.ts");
const laneRouteSrc = read("../app/api/workers/tonnage-lane/route.ts");
const chainSrc = read("../lib/chat/chain.ts");
const dispatchSrc = read("../lib/mcp/dispatch.ts");
const registrySrc = read("../lib/copilot/registry.ts");
const vercelJson = read("../vercel.json");

/* ══════════════ 1. ENTRY — EVERY RESOLUTION ASK ENTERS THE LOOP ══════════════ */

const LINKED = { cargo_order_id: "11111111-1111-4111-8111-111111111111" };

test("X55.4 entry: the original narrow phrases still enter (a linked order)", () => {
  for (const ask of [
    "find me vessels for this cargo",
    "find suitable tonnage for this stem",
    "who can lift this cargo",
    "resolve this order",
    "tonnage search for this one",
    "what vessels can we put on this",
    "candidates for this stem",
    "match this cargo",
    "cover this stem",
  ]) {
    const v = loopEntryVerdict({ message: ask, linkedRefs: LINKED });
    assert.equal(v.loop, true, `"${ask}" — the narrow phrases are all still admitted`);
    assert.match(v.reason, /tonnage resolution/);
  }
});

test("X55.4 entry: the broadened shapes — a resolution ask in its real clothes enters", () => {
  for (const ask of [
    "any tonnage for this stem?",
    "tonnage to cover this cargo",
    "vessels for a 30k wheat stem like this one",
    "screen the candidates for this",
    "shortlist this board",
    "rank the hulls for this order",
    "run matching",
    "re-run the board",
    "work this order",
    "what have we got for this one",
    "who's open for this window",
  ]) {
    const v = loopEntryVerdict({ message: ask, linkedRefs: LINKED });
    assert.equal(v.loop, true, `"${ask}" should read as a resolution ask (X55.4 broadening)`);
  }
});

test("X55.4 entry: an order pasted into chat enters with NO linked refs (the loop registers it itself)", () => {
  for (const ask of [
    // the corn ask that produced the X51.6 act-first fix
    "1/ pmx Brz corn, POL 1sp/1sb Sts/Tub/Pgua/Sfco sellers optn, POD BIK Iran, 2H Sept, 8k pwwd shex",
    // the bare tonnage-ask shape X55.4 widened the place signal for
    "30k wheat Novorossiysk → Mersin, 10-15 Sep",
  ]) {
    const v = loopEntryVerdict({ message: ask, linkedRefs: null });
    assert.equal(v.loop, true, `"${ask.slice(0, 40)}…" IS an order — the loop takes it`);
  }
});

test("X55.4 entry: the precise non-resolution classes stay OUT even on a linked thread", () => {
  for (const ask of [
    "estimate this voyage",
    "what's the TCE for a supra doing this run",
    "calculate laytime on the Tuapse fixture",
    "who owns MV ALPHA",
    "draft an email to the owners",
    "write the firm offer for this one",
    "how's the market in the Black Sea",
    "show me the board",
    "what's on the board right now",
    "status of the resolution loop",
  ]) {
    const v = loopEntryVerdict({ message: ask, linkedRefs: LINKED });
    assert.equal(v.loop, false, `"${ask}" is a one-shot read — the chat chain answers it in a hop`);
  }
});

test("X55.4 entry: a resolution phrase with no linked order and no order in the text stays out", () => {
  const v = loopEntryVerdict({ message: "find me vessels for this cargo", linkedRefs: null });
  assert.equal(v.loop, false);
  assert.match(v.reason, /not linked to a cargo order/);
});

/* ══════════════ 2. THE RETIREMENT — the relay is gone, the response drives ══════════════ */

test("X55.4 retirement: no dispatchPhase self-relay survives in the lane — the response carries `next`", () => {
  assert.ok(!laneSrc.includes("dispatchPhase("), "the phase relay is retired — no phase fires its successor");
  assert.ok(!laneSrc.includes("recordHandoff("), "the watchdog's handoff stamps died with the relay");
  assert.ok(!laneSrc.includes('fetch(`${origin}/api/workers/tonnage-lane`'), "the lane never POSTs to itself");
  // the drive-forward state rides every non-terminal answer instead:
  // start → enrich, enrich → enrich|price (with the answered-empty union),
  // price slice N → slice N+1 with the run id
  assert.ok(laneSrc.includes('next: { phase: "enrich", depth: 0, lane_slice: 0 }'), "start's answer carries the enrich call spec");
  assert.ok(laneSrc.includes('next: { phase: "price", depth: 0, lane_slice: laneSlice + 1, run_id: runId }'),
    "a mid-run price slice carries the next window + the run id");
  assert.ok(laneSrc.includes("answered_empty: answeredEmptyUnion.slice(0, 2000)"),
    "the per-run answered-empty exclusion rides the enrich `next` spec");
  // the price-slice re-entry: a slice whose window already persisted answers
  // from the run row's slicing cursor instead of recomputing
  assert.ok(laneSrc.includes("already persisted against run"), "the overrun re-issue is cheap and idempotent");
});

test("X55.4 retirement: the pacing claim survives — one trigger = one run, and the winner is a loop run", () => {
  assert.ok(laneSrc.includes('if (phase === "start") {'), "the intent is claimed at START only");
  assert.ok(laneSrc.includes("lane_run_intents"), "the intents table still serves the pacing refusal");
  assert.ok(laneSrc.includes("status: 409"), "a second trigger inside the window is refused");
});

test("X55.4 retirement: the tonnage-lane route executes an explicit {phase, lane_slice, run_id} and returns — no self-dispatch", () => {
  assert.ok(laneRouteSrc.includes('phase: z.enum(["start", "enrich", "price"]).optional()'), "the phase is the caller's choice");
  assert.ok(laneRouteSrc.includes("lane_slice: z.number().int().min(0).max(12).optional()"), "the window index rides the call");
  assert.ok(laneRouteSrc.includes("run_id: z.string().uuid().optional()"), "the run id threads call-to-call");
  assert.ok(laneRouteSrc.includes("answered_empty: z.array(z.number().int().positive()).max(2000).optional()"), "the exclusion threads too");
  assert.ok(!laneRouteSrc.includes("dispatchPhase"), "the route has no relay either");
  // a terminal answer still fires board_ready — the wake event a parked loop
  // waits on (X51.2); a mid-drive 202 never fires it
  assert.ok(laneRouteSrc.includes("WAKE_EVENTS.board_ready"), "the terminal board wakes parked loops");
  assert.ok(laneRouteSrc.includes("stillRunning"), "…and only the terminal answer fires it");
});

test("X55.4 retirement: the chain-watch cron is OUT; the route stays as the manual door; the registries hold parity", () => {
  const cfg = JSON.parse(vercelJson) as { crons: { path: string; schedule: string }[] };
  assert.ok(!cfg.crons.some((c) => c.path.includes("chain-watch")), "vercel.json has no chain-watch entry — the cron is DELETED");
  assert.ok(cfg.crons.some((c) => c.path === "/api/workers/loop-wake"), "the loop's own wake dispatcher cron stands");

  // the route stays — a pre-retirement stranded intent or a quiet sweep
  // circle can still be refired BY HAND (the X55.2/X55.6 precedent)
  const chainWatchSrc = read("../app/api/workers/chain-watch/route.ts");
  assert.ok(chainWatchSrc.includes("export async function POST"), "the manual door stays");
  assert.ok(chainWatchSrc.includes("MANUAL door"), "and is named as such");

  // the anomalies registry does NOT watch it (a scheduler that never calls
  // must not alarm), and the pipeline tab declares it unscheduled
  const anomaliesSrc = read("../app/api/ops/anomalies/route.ts");
  assert.ok(!/\{\s*worker:\s*"chain-watch"/.test(anomaliesSrc), "no registry entry watches a dead cron");
  const pipelineSrc = read("../app/api/ops/pipeline/route.ts");
  assert.ok(/UNSCHEDULED_WORKERS[\s\S]*worker:\s*"chain-watch"/.test(pipelineSrc),
    "UNSCHEDULED_WORKERS declares the removal deliberate (the ops-incidents parity pattern)");
});

test("X55.4 retirement: the commissioned sweep's follow-up is a LOOP, never the bare worker", () => {
  const sweepSrc = read("../app/api/workers/ais-sweep/route.ts");
  assert.ok(sweepSrc.includes("startResolutionLoop"), "a completed circle with no live loop starts one");
  assert.ok(sweepSrc.includes("resolution_loops"), "a live loop over the order is found, not duplicated");
  assert.ok(!sweepSrc.includes('`${origin}/api/workers/tonnage-lane`'),
    "the bare lane fire is gone — a start phase with nobody driving the follow-ons was the stranded-hop shape");
});

test("X55.4 retirement: a direct desk trigger (lane_trigger tonnage-lane) maps to a LOOP run", async () => {
  const T = "aaaaaaaa-1111-4111-8111-111111111111";
  const ORDER = "bbbbbbbb-2222-4222-8222-222222222222";
  const fired: { url: string; body: Record<string, unknown> }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    fired.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  }) as typeof fetch;
  const prevOrigin = process.env.APP_ORIGIN;
  const prevSecret = process.env.INGEST_WEBHOOK_SECRET;
  process.env.APP_ORIGIN = "https://test";
  process.env.INGEST_WEBHOOK_SECRET = "s";
  try {
    const fake = fakeSupabase({
      worker_runs: [],
      resolution_loops: [],
      loop_steps: [],
      chat_threads: [],
      declared_opens: [],
      cargo_orders: [{
        id: ORDER, tenant_id: T, load_port: "NOVOROSSIYSK", disch_port: "MERSIN",
        laycan_from: "2026-09-10", laycan_to: "2026-09-15", stem_qty: 30000,
      }],
    } as unknown as FakeRows);
    const res = await runMcpAction(
      { db: fake.db as unknown as SupabaseClient, origin: "https://test", secret: "s" },
      "lane_trigger", T,
      { lane: "tonnage-lane", body: { cargo_order_id: ORDER } },
    );
    assert.equal(res.status, 200);
    const body = res.body as { dispatched: boolean; loop_id?: string; note?: string };
    assert.equal(body.dispatched, true, "the trigger dispatched — the loop run, not the worker");
    assert.ok(body.loop_id, "a loop run is the dispatch's payload");
    assert.match(body.note ?? "", /X55.4/);
    // the fire went to loop-run; the tonnage-lane worker was NEVER fired bare
    // (a start phase with nobody driving the follow-ons stalls)
    assert.ok(fired.some((f) => f.url.includes("/api/workers/loop-run")), "the loop worker was dispatched");
    assert.ok(!fired.some((f) => f.url.includes("/api/workers/tonnage-lane")), "the lane is the loop's instrument, never the trigger's target");
    const loopInsert = fake.to("resolution_loops").find((w) => w.op === "insert");
    assert.ok(loopInsert, "the loop run is the durable state");
    assert.equal((loopInsert!.row as Record<string, unknown>).cargo_order_id, ORDER);
  } finally {
    globalThis.fetch = realFetch;
    if (prevOrigin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = prevOrigin;
    if (prevSecret === undefined) delete process.env.INGEST_WEBHOOK_SECRET; else process.env.INGEST_WEBHOOK_SECRET = prevSecret;
  }
});

test("X55.4 retirement: a direct trigger while a live loop owns the order is REFUSED — one trigger = one run", async () => {
  const T = "aaaaaaaa-1111-4111-8111-111111111111";
  const ORDER = "bbbbbbbb-2222-4222-8222-222222222222";
  const fired: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    fired.push(String(url));
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  }) as typeof fetch;
  try {
    const fake = fakeSupabase({
      worker_runs: [],
      resolution_loops: [{
        id: "cccccccc-3333-4333-8333-333333333333", tenant_id: T, cargo_order_id: ORDER,
        status: "running",
      }],
    } as unknown as FakeRows);
    const res = await runMcpAction(
      { db: fake.db as unknown as SupabaseClient, origin: "https://test", secret: "s" },
      "lane_trigger", T,
      { lane: "tonnage-lane", body: { cargo_order_id: ORDER } },
    );
    const body = res.body as { refused?: boolean; reason?: string };
    assert.equal(body.refused, true);
    assert.match(body.reason ?? "", /one trigger = one run/);
    assert.equal(fired.length, 0, "a refused trigger fires nothing");
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ══════════════ 3. THE FALLTHROUGH — a resolution ask dispatches a LOOP run ══════════════ */

const T_TENANT = "11111111-1111-4111-8111-111111111111";
const T_THREAD = "22222222-2222-4222-8222-222222222222";
const T_ORDER = "44444444-4444-4444-8444-444444444444";

function fallthroughTables(): FakeRows {
  return {
    chat_threads: [{
      id: T_THREAD, tenant_id: T_TENANT, desk_id: null, title: null,
      kind: "adhoc", linked_refs: { cargo_order_id: T_ORDER }, archived_at: null,
      created_at: "2026-08-06T00:00:00.000Z",
    }],
    chat_messages: [],
    thread_state: [],
    stage_outcomes: [],
    client_profiles: [],
    chat_assemblies: [],
    ops_incidents: [],
    audit_log: [],
    declared_opens: [],
    resolution_loops: [],
    loop_steps: [],
    cargo_orders: [{
      id: T_ORDER, tenant_id: T_TENANT, load_port: "NOVOROSSIYSK", disch_port: "MERSIN",
      laycan_from: "2026-09-10", laycan_to: "2026-09-15", stem_qty: 30000,
    }],
  } as unknown as FakeRows;
}

function withLoopEnv(fn: () => Promise<void>): Promise<void> {
  const prevOrigin = process.env.APP_ORIGIN;
  const prevSecret = process.env.INGEST_WEBHOOK_SECRET;
  // sourcing stays ON (an unset key parks the turn in compose before the
  // entry verdict is ever read — the hop we are testing)
  const prevOpenrouter = process.env.OPENROUTER_API_KEY;
  process.env.APP_ORIGIN = "https://test";
  process.env.INGEST_WEBHOOK_SECRET = "s";
  process.env.OPENROUTER_API_KEY = "test-key";
  return fn().finally(() => {
    if (prevOrigin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = prevOrigin;
    if (prevSecret === undefined) delete process.env.INGEST_WEBHOOK_SECRET; else process.env.INGEST_WEBHOOK_SECRET = prevSecret;
    if (prevOpenrouter === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = prevOpenrouter;
  });
}

test("X55.4 fallthrough: a resolution ask at the chat plan hop dispatches a LOOP run — the planner is never paid", async () => {
  const fired: { url: string; body: Record<string, unknown> }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    fired.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  }) as typeof fetch;
  try {
    await withLoopEnv(async () => {
      const fake = fakeSupabase(fallthroughTables());
      const r = await runChainHop(fake.db as never, { origin: "https://test", secret: "s" }, {
        tenant_id: T_TENANT, thread_id: T_THREAD, user_message: "find me vessels for this cargo", hop: "plan",
      });
      assert.equal(r.next, false, "the turn does NOT continue on the chain — the loop owns the ask from here");
      assert.equal(r.terminal?.ok, true);
      assert.match(r.label, /resolution loop .* dispatched/);
      // the loop worker was fired with the created run; the planner (a paid
      // model call) and the chain's next hop were not
      const loopFire = fired.find((f) => f.url.includes("/api/workers/loop-run"));
      assert.ok(loopFire, "the loop run was dispatched");
      const loopInsert = fake.to("resolution_loops").find((w) => w.op === "insert");
      assert.ok(loopInsert, "the run row exists");
      assert.equal(String((loopFire!.body as { loop_id?: string }).loop_id), String((loopInsert!.row as { id?: string }).id),
        "the dispatched run IS the created row");
      assert.equal((loopInsert!.row as Record<string, unknown>).cargo_order_id, T_ORDER);
      assert.ok(!fired.some((f) => f.url.includes("openrouter")), "the planner was never paid for a plan the loop re-derives");
      assert.ok(!fired.some((f) => f.url.includes("/api/workers/chat-turn")), "no chain hop follows a resolution ask (X55.4)");
      assert.ok(!fired.some((f) => f.url.includes("/api/workers/tonnage-lane")), "the chain never fires the lane directly");
      // step 0 narrates the opening — the desk sees the run start
      const step0 = fake.to("loop_steps").find((w) => w.op === "insert");
      assert.ok(step0, "the loop's opening line is on the transcript");
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("X55.4 fallthrough: a dispatch failure PARKS the loop on the wake timer — never the retired chain", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).includes("/api/workers/loop-run")) throw new Error("connection refused");
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  }) as typeof fetch;
  try {
    await withLoopEnv(async () => {
      const fake = fakeSupabase(fallthroughTables());
      const r = await runChainHop(fake.db as never, { origin: "https://test", secret: "s" }, {
        tenant_id: T_TENANT, thread_id: T_THREAD, user_message: "who can lift this stem", hop: "plan",
      });
      assert.equal(r.next, false, "no chain continuation — the chain cannot produce a board any more");
      assert.equal(r.terminal?.degraded, true, "honest: queued, not answered");
      assert.match(r.terminal?.detail ?? "", /resolution loop queued, not dispatched/);
      assert.match(r.label, /queued for the wake dispatcher/);
      // the loop row is parked on the one-minute timer — the wake sweep owns
      // the retry (the chain-watch lesson, applied to the loop's dispatcher)
      const parked = fake.to("resolution_loops").find((w) => w.op === "update"
        && (w.row as { status?: string }).status === "parked");
      assert.ok(parked, "the created-but-undispatched loop is parked, not left `running` with nothing coming");
      assert.ok((parked!.row as { wake_at?: string }).wake_at, "…on a timer the wake cron sweeps");
      assert.match(String((parked!.row as { parked_reason?: string }).parked_reason), /wake cron|wake dispatcher/);
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ══════════════ 4. THE LOOP NEVER LOSES A LANE ══════════════ */

test("X55.4 never-loses-a-lane: the synchronous drive is sized to fit the hop under the route's ceiling", () => {
  // the loop AWAITS a lane phase as one instrument execution; the await must
  // fit inside the hop, and the hop under the route's 800 s platform ceiling
  assert.ok(LANE_PHASE_SYNC_MS < LOOP_HOP_MS, "the phase await fits inside the loop hop with the persist margin");
  assert.ok(LOOP_HOP_MS < 800_000, "the hop fits the route's maxDuration");
  const loopRunRoute = read("../app/api/workers/loop-run/route.ts");
  assert.match(loopRunRoute, /maxDuration = 800/, "the route carries the ceiling the phase-drive needs");
  // the capability's race ceiling sits above the awaited phase
  assert.ok(registrySrc.includes("timeoutMs: 585_000"), "run_matching's timeout clears the synchronous window");
  assert.ok(registrySrc.includes('ctx.turnId?.startsWith("loop:")'),
    "the phase-drive branch runs ONLY for the loop caller — every other caller keeps the 5 s fire-and-confirm shape");
});

test("X55.4 never-loses-a-lane: an outlived phase is a named re-issue, never a lost run", () => {
  assert.ok(registrySrc.includes("outlived the"), "the timeout case is named in the outcome");
  assert.ok(registrySrc.includes("reissue"), "…and carries the SAME call to re-issue — the lane's cursors make the re-entry cheap");
  assert.ok(registrySrc.includes("do NOT start a fresh run"), "a rival run is refused by construction, not by advice alone");
});

test("X55.4 never-loses-a-lane: the stalled-running resurrection is the chain-watch's job, moved (row test)", () => {
  const now = new Date("2026-08-24T12:00:00.000Z");
  const stale = new Date(now.getTime() - STALE_RUNNING_MS - 60_000).toISOString();
  const fresh = new Date(now.getTime() - 5 * 60_000).toISOString();
  // a RUNNING loop whose last hop ended past the threshold: the platform kill
  // mid-hop — the exact failure chain-watch existed for
  assert.equal(staleRunningDue({ status: "running", updated_at: stale }, now), true);
  // a running loop inside a live hop is left alone
  assert.equal(staleRunningDue({ status: "running", updated_at: fresh }, now), false);
  // a PARKED loop is the timer/event dispatcher's business, never this sweep's
  assert.equal(staleRunningDue({ status: "parked", updated_at: stale }, now), false);
  assert.equal(staleRunningDue({ status: "done", updated_at: stale }, now), false);
});

test("X55.4 never-loses-a-lane: the wake sweep re-fires a stalled running loop (behavioral)", async () => {
  const now = new Date("2026-08-24T12:00:00.000Z");
  const STALE_LOOP = "55555555-5555-4555-8555-555555555555";
  const LIVE_LOOP = "66666666-6666-4666-8666-666666666666";
  const fired: { url: string; body: Record<string, unknown> }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    fired.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  }) as typeof fetch;
  try {
    const fake = fakeSupabase({
      resolution_loops: [
        { id: STALE_LOOP, tenant_id: T_TENANT, status: "running", updated_at: new Date(now.getTime() - STALE_RUNNING_MS - 60_000).toISOString(), wake_at: null, wake_event: null, wake_ref: null, parked_reason: null },
        // a loop inside a live hop must NOT be resurrected — that is how
        // duplicated vendor spend starts
        { id: LIVE_LOOP, tenant_id: T_TENANT, status: "running", updated_at: new Date(now.getTime() - 5 * 60_000).toISOString(), wake_at: null, wake_event: null, wake_ref: null, parked_reason: null },
      ],
    } as unknown as FakeRows);
    const stats = await runWakeSweep(fake.db as never, { origin: "https://test", secret: "s" }, { now });
    assert.equal(stats.stalled, 1, "exactly the stalled loop was resurrected");
    const refires = fired.filter((f) => f.url.includes("/api/workers/loop-run"));
    assert.deepEqual(refires.map((f) => f.body.loop_id), [STALE_LOOP], "the stalled loop was re-fired; the live hop was left alone");
    assert.equal(stats.errors.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ══════════════ 5. PARITY AS A MEASUREMENT, NOT A GATE ══════════════ */

const golden71Shape = [{ imo: 1, name: "ALPHA" }, { imo: 2, name: "BETA" }];
const paritySide = (label: string, rows: { imo: number; name: string }[]): ParitySide => ({
  label,
  rows: rows.map((r) => ({ imo: r.imo, name: r.name, reachable: true, willingness: "proven", be_freight_usd_mt: null })),
});

test("X55.4 parity: the measurement RECORDS — the audit log carries the whole report", async () => {
  const report = compareParity(golden71Shape, paritySide("chain", golden71Shape), paritySide("loop", golden71Shape));
  const fake = fakeSupabase({ audit_log: [] } as unknown as FakeRows);
  const rec = await recordParityReport(fake.db as never, report, {
    chain_run_id: "11111111-1111-4111-8111-111111111111",
    loop_run_id: "22222222-2222-4222-8222-222222222222",
    golden: "golden-71.json",
  });
  assert.equal(rec.recorded, true);
  const append = fake.to("audit_log").find((w) => w.op === "insert");
  assert.ok(append, "the report is on the immutable ledger");
  const toolCall = (append!.row as { tool_call: Record<string, unknown> }).tool_call;
  assert.equal(toolCall.kind, "x51-switchover-measurement");
  assert.ok("axes" in toolCall && "verdict" in toolCall && "passed" in toolCall,
    "the axes, the deltas and the verdict survive the boards they measured");
});

test("X55.4 parity: the harness is a tool run ONCE during switchover — its verdict never decides the exit code", () => {
  const toolSrc = read("../tools/eval/parity-run.ts");
  assert.ok(toolSrc.includes("recordParityReport"), "the run records into the audit log");
  assert.ok(toolSrc.includes("tools/eval/runs") || toolSrc.includes("RUNS_DIR"), "…and as a runs/ artifact");
  assert.ok(toolSrc.includes("the verdict never decides the exit code"), "a measurement, not a gate — named in the code");
  assert.ok(!toolSrc.includes("report.passed ? 0 : 1"), "a NOT-MET is a finding to read, never a rollback switch");
  // the parity module itself no longer speaks of gating the retirement
  const paritySrc = read("../lib/copilot/loop/parity.ts");
  assert.ok(!paritySrc.includes("chain STAYS the resolution path"), "the gate-era rollback text is dead with the chain");
  assert.ok(paritySrc.includes("MEASUREMENT, not a rollback switch"), "the verdict text is honest about what a NOT-MET means now");
});

/* ══════════════ 6. MAX_REPLANS DIES WITH THE CHAIN — the boundary named ══════════════ */

test("X55.4 caps: the MAX_REPLANS constant is gone; the one-revision doctrine survives on guards, not a counter", () => {
  const plansSrc = read("../lib/copilot/plans.ts");
  assert.ok(!/export const MAX_REPLANS/.test(plansSrc), "the chain-era constant died with the chain");
  assert.ok(plansSrc.includes("MAX_REPLANS is DEAD"), "the death is recorded where the constant lived");
  for (const [name, src] of [
    ["planner", read("../lib/copilot/planner.ts")],
    ["runner", read("../lib/copilot/runner.ts")],
    ["chat chain", chainSrc],
  ] as const) {
    assert.ok(!/import \{[^}]*MAX_REPLANS/.test(src), `${name} no longer imports the dead constant`);
    assert.ok(!/MAX_REPLANS\s*[>=<]/.test(src), `${name} no longer READS the dead constant (a comment naming its death is the record, not a use)`);
  }
  // the boundary: the legacy non-resolution turn keeps ONE revision, enforced
  // by the `!input.plan` guard (the recursion sets it, so a revision can
  // never earn a revision) and the `!reasoning` gate (never the seat's path)
  const runnerSrc = read("../lib/copilot/runner.ts");
  assert.ok(runnerSrc.includes("if (!reasoning && !input.plan && plan.calls.length > 0"),
    "the surviving one-revision doctrine is guard-enforced, budget-bounded elsewhere");
  // the chat chain survives for NON-resolution turns — its hop bound is the
  // turn's, and it is not the chain-era resolution path
  assert.ok(chainSrc.includes("CHAIN_MAX_HOPS"), "the chat turn's own functions are untouched");
});
