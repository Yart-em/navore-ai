/**
 * X42.18 — the copilot planner seat revival: the dead-man's model ladder
 * (kimi → kimi retry → qwen3.8-max), the retired D1 provider pin, provider
 * recording, and the chained-turn orchestrator.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BACKBONE_FALLBACK_MODEL, BACKBONE_KIMI_ATTEMPTS, backboneModelForAttempt, chatJsonBackbone } from "../lib/llm/backbone";
import { MODELS } from "../lib/openrouter";

const plannerSrc = readFileSync(new URL("../lib/copilot/planner.ts", import.meta.url), "utf8");
const seatSrc = readFileSync(new URL("../lib/chat/seat.ts", import.meta.url), "utf8");
const adjudicateSrc = readFileSync(new URL("../lib/contacts/adjudicate.ts", import.meta.url), "utf8");
const contradictSrc = readFileSync(new URL("../lib/market/contradict.ts", import.meta.url), "utf8");
const openrouterSrc = readFileSync(new URL("../lib/openrouter.ts", import.meta.url), "utf8");

/* ── Batch 1: the ladder ── */

test("X42.18(a): the ladder is kimi on attempts 1-2, the dead-man's model on 3+", () => {
  assert.equal(BACKBONE_KIMI_ATTEMPTS, 2, "the desk's rule: kimi fails TWICE before the switch");
  assert.equal(backboneModelForAttempt(1), MODELS.backbone);
  assert.equal(backboneModelForAttempt(2), MODELS.backbone, "the first fallback IS the retry");
  assert.equal(backboneModelForAttempt(3), BACKBONE_FALLBACK_MODEL);
  assert.equal(backboneModelForAttempt(7), BACKBONE_FALLBACK_MODEL);
  assert.equal(BACKBONE_FALLBACK_MODEL, "qwen/qwen3.8-max", "Artem's named dead-man's model");
});

type FakeUsage = { prompt_tokens: number; completion_tokens: number; total_tokens: number; cache_read_tokens: number } | null;
type FakeCall = (opts: { model: string }) => Promise<{ data: unknown; modelId: string; provider: string | null; usage: FakeUsage }>;

test("X42.18(a): chatJsonBackbone — first-try success makes ONE call, on the primary", async () => {
  const models: string[] = [];
  const call: FakeCall = async (o) => { models.push(o.model); return { data: { ok: 1 }, modelId: o.model, provider: "Moonshot", usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8, cache_read_tokens: 0 } }; };
  const r = await chatJsonBackbone({ system: "s", user: "u", jsonSchema: { name: "t", schema: {} } }, call as never);
  assert.equal(r.attempts, 1);
  assert.deepEqual(models, [MODELS.backbone]);
  assert.equal(r.provider, "Moonshot", "the serving provider comes back for the ledger (D1 by recording)");
  assert.equal(r.usage?.total_tokens, 8);
});

test("X42.18(a): a kimi failure retries kimi once, then succeeds — qwen never fires", async () => {
  const models: string[] = [];
  const call: FakeCall = async (o) => {
    models.push(o.model);
    if (models.length === 1) throw Object.assign(new Error("upstream 500"), { usage: { prompt_tokens: 2, completion_tokens: 0, total_tokens: 2, cache_read_tokens: 0 } });
    return { data: { ok: 1 }, modelId: o.model, provider: "Fireworks", usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8, cache_read_tokens: 0 } };
  };
  const r = await chatJsonBackbone({ system: "s", user: "u", jsonSchema: { name: "t", schema: {} } }, call as never);
  assert.equal(r.attempts, 2);
  assert.deepEqual(models, [MODELS.backbone, MODELS.backbone], "the retry is kimi again — a fresh provider roll");
  assert.equal(r.usage?.total_tokens, 10, "the burned attempt's tokens count (X21.7)");
});

test("X42.18(a): two kimi failures fire the dead-man's switch; a fourth failure throws with every attempt named", async () => {
  const models: string[] = [];
  const call: FakeCall = async (o) => {
    models.push(o.model);
    if (models.length === 3) return { data: { ok: 1 }, modelId: o.model, provider: "Alibaba", usage: null };
    throw new Error(`boom ${models.length}`);
  };
  const r = await chatJsonBackbone({ system: "s", user: "u", jsonSchema: { name: "t", schema: {} } }, call as never);
  assert.deepEqual(models, [MODELS.backbone, MODELS.backbone, "qwen/qwen3.8-max"]);
  assert.equal(r.provider, "Alibaba");

  const models2: string[] = [];
  const always: FakeCall = async (o) => { models2.push(o.model); throw new Error(`down ${models2.length}`); };
  await assert.rejects(
    () => chatJsonBackbone({ system: "s", user: "u", jsonSchema: { name: "t", schema: {} } }, always as never),
    (e: Error) => {
      assert.match(e.message, /backbone ladder exhausted/);
      assert.match(e.message, /attempt 1[\s\S]*attempt 2[\s\S]*attempt 3/, "every attempt named with its model");
      return true;
    },
  );
  assert.deepEqual(models2, [MODELS.backbone, MODELS.backbone, "qwen/qwen3.8-max"], "exactly three calls — the ladder is bounded");
});

test("X42.18(a): the planner's D1 pin is retired — no provider option leaves the planner, the ladder picks the model", () => {
  assert.ok(!plannerSrc.includes("COPILOT_PROVIDER = {"), "the pin constant is gone");
  assert.ok(!plannerSrc.includes("provider: COPILOT_PROVIDER"), "no provider option on the planner call");
  assert.ok(plannerSrc.includes("backboneModelForAttempt(input.attempt ?? 1)"), "the ladder decides");
  assert.ok(plannerSrc.includes("provider: raw.provider ?? null"), "the serving provider is RECORDED (D1's drift need, met by the ledger)");
});

test("X42.18(a): ALL backbone-tier seats ride the ladder — seat escalation, adjudication, contradiction", () => {
  assert.ok(seatSrc.includes("chatJsonBackbone"), "seat-inference escalation");
  assert.ok(adjudicateSrc.includes("chatJsonBackbone"), "contact adjudication");
  assert.ok(contradictSrc.includes("chatJsonBackbone"), "market contradiction gate");
});

test("X42.18(a): chatJson returns the serving provider (additive)", () => {
  assert.ok(openrouterSrc.includes("provider: string | null"), "the result type carries it");
  assert.ok(openrouterSrc.includes('typeof payload.provider === "string"'), "extracted from the OpenRouter payload");
  assert.ok(openrouterSrc.includes("require_parameters: true"), "the schema-capability filter stays the default (the pin's real job)");
});

/* ── Batch 3: the deterministic fallback router ── */

import { fallbackRoute } from "../lib/copilot/fallback-router";
import { runChainHop, reconstructSourcing, CHAIN_DEADLINE_MS, CHAIN_PLANNER_TIMEOUT_MS } from "../lib/chat/chain";
import { argsHash } from "../lib/copilot/runner";
import { fakeSupabase, type FakeRows } from "./fake-supabase";

test("X42.18(b): the router fires the one obvious capability, or nothing", () => {
  // the desk's real ask — class + lane, no numbers
  const supras = fallbackRoute("do you see any supras from turkey med to djib");
  assert.ok(supras, "a class ask must match");
  assert.equal(supras!.calls[0].capability, "tonnage_search");
  assert.equal(supras!.calls[0].args.vessel_class, "supramax");

  // bare IMO → vessel_lookup + tonnage_search (the SOW mapping, verbatim)
  const imo = fallbackRoute("what about 9377403?");
  assert.equal(imo!.calls[0].capability, "vessel_lookup");
  assert.deepEqual(imo!.calls[0].args, { imo: 9377403 });
  assert.equal(imo!.calls[1].capability, "tonnage_search");

  // "who can show" → regulatory_reachability
  const reach = fallbackRoute("who can show 9377403 to a ukrainian cargo?");
  assert.equal(reach!.calls[0].capability, "regulatory_reachability");

  // a vessel order → the inverse funnel
  const order = fallbackRoute("MV YALISSA 55000 dwt open Jorf Lasfar");
  assert.equal(order!.calls[0].capability, "run_cargo_matching");
  assert.equal(order!.calls[0].args.vessel_name, "YALISSA");
  assert.equal(order!.calls[0].args.dwt, 55000);

  // a cargo order → the tonnage board scoped to the lane (dates are never invented)
  const cargo = fallbackRoute("30,000 mt grain Rotterdam to Singapore, laycan next week");
  assert.equal(cargo!.calls[0].capability, "tonnage_search");
  assert.ok(cargo!.calls[0].args.area, "scoped to the load side");
  assert.equal(cargo!.calls[0].args.dwt_min, 18000);

  // a greeting matches NOTHING — memory-only is the honest answer there
  assert.equal(fallbackRoute("good morning, how are you?"), null);
});

/* ── the chained turn, RUN ── */

const T_TENANT = "11111111-1111-4111-8111-111111111111";
const T_THREAD = "22222222-2222-4222-8222-222222222222";
const T_MSG = "33333333-3333-4333-8333-333333333333";

function chainTables(extra?: Partial<FakeRows>): FakeRows {
  return {
    chat_threads: [{
      id: T_THREAD, tenant_id: T_TENANT, desk_id: null, title: null,
      kind: "adhoc", linked_refs: {}, archived_at: null,
      created_at: "2026-08-06T00:00:00.000Z",
    }],
    chat_messages: [],
    thread_state: [],
    stage_outcomes: [],
    client_profiles: [],
    chat_assemblies: [],
    ops_incidents: [],
    audit_log: [],
    ...extra,
  } as FakeRows;
}

/** fetch stub: openrouter calls answered per schema name; chain re-fires captured. */
function stubFetch(opts: {
  plan?: unknown; planStatus?: number; reply?: unknown;
  fired: unknown[];
}) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    const u = String(url);
    if (u.includes("/api/workers/chat-turn")) {
      opts.fired.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }
    if (u.includes("openrouter.ai")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const schemaName = body?.response_format?.json_schema?.name;
      if (schemaName === "retrieval_plan" && opts.planStatus && opts.planStatus !== 200) {
        return new Response("upstream exploded", { status: opts.planStatus });
      }
      const payload = schemaName === "retrieval_plan" ? opts.plan : opts.reply;
      return new Response(JSON.stringify({
        model: "moonshotai/kimi-k3",
        provider: "Moonshot AI",
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(payload) } }],
      }), { status: 200 });
    }
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  const prev = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "test-key";
  return () => {
    globalThis.fetch = real;
    if (prev === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prev;
  };
}

const GOOD_PLAN = {
  ask_type: "tonnage_screening",
  calls: [{ capability: "tonnage_search", args: { area: "danube" }, why: "the ask" }],
  inferences: [], not_fetching: [], clarify: null, stretch: null,
};
const GOOD_REPLY = { reply: "three supras open in the east med.", cited_ids: [], used_numbers: [], asked: null };

test("X42.18(a): the PLAN hop plans at 240s, persists provider + turn_id, and fires SOURCE", async () => {
  const fired: unknown[] = [];
  const restore = stubFetch({ plan: GOOD_PLAN, reply: GOOD_REPLY, fired });
  try {
    const fake = fakeSupabase(chainTables());
    const r = await runChainHop(fake.db as never, { origin: "https://test", secret: "s" }, {
      tenant_id: T_TENANT, thread_id: T_THREAD, user_message: "any supras open in the danube?", hop: "plan",
    });
    assert.equal(r.next, true, "the next hop was dispatched");
    assert.equal(fired.length, 1);
    const next = fired[0] as { hop: string; schedule: { capability: string }[]; turn_id: string; plan_outcome_id: string };
    assert.equal(next.hop, "source");
    assert.equal(next.schedule[0].capability, "tonnage_search");
    assert.ok(next.turn_id.includes(T_THREAD), "the turn id keys the chain's outcomes");
    // the plan outcome: provider recorded, turn tagged, attempt counted
    const planWrite = fake.to("stage_outcomes").find((w) => (w.row as { kind?: string }).kind === "retrieval_plan");
    assert.ok(planWrite, "the plan is persisted before anything runs (citable)");
    const payload = (planWrite!.row as { payload: Record<string, unknown> }).payload;
    assert.equal(payload.provider, "Moonshot AI", "D1 by recording, not pinning");
    assert.equal(payload.turn_id, next.turn_id);
    assert.equal(payload.attempt, 1);
    // the thread's marker was stamped with the hop label
    const markerWrite = fake.to("chat_threads").find((w) => ((w.row as { turn_marker?: { hop?: string } }).turn_marker?.hop === "plan"));
    assert.ok(markerWrite, "per-hop marker stamped");
  } finally { restore(); }
});

test("X42.18(a): the ladder across hops — kimi, kimi, then the router floor when qwen also fails", async () => {
  const fired: unknown[] = [];
  const restore = stubFetch({ planStatus: 500, reply: GOOD_REPLY, fired });
  try {
    const env = { origin: "https://test", secret: "s" };
    const ask = "any supras from turkey med to djib";
    // attempt 1
    const fake1 = fakeSupabase(chainTables());
    await runChainHop(fake1.db as never, env, { tenant_id: T_TENANT, thread_id: T_THREAD, user_message: ask, hop: "plan" });
    let next = fired[fired.length - 1] as { hop: string; plan_attempts: number; message_id: string; turn_id: string };
    assert.equal(next.hop, "plan", "attempt 1 failed → the retry rides the NEXT hop");
    assert.equal(next.plan_attempts, 1);
    // hop 2's prep must find the ask — the fake does not read back inserts,
    // so each hop gets a fresh fake seeded with the persisted message, its id
    // normalized to the uuid the chain body requires (production reads it back)
    const msgRow = { ...(fake1.to("chat_messages").map((w) => w.row)[0] as Record<string, unknown>), id: T_MSG };
    const seed = () => chainTables({ chat_messages: [msgRow] as never });
    // attempt 2 (still kimi)
    const fake2 = fakeSupabase(seed());
    await runChainHop(fake2.db as never, env, { ...next, message_id: T_MSG, turn_id: `${T_THREAD}:${T_MSG}`, tenant_id: T_TENANT, thread_id: T_THREAD, user_message: ask, retrieved: [], hop_index: 1 });
    next = fired[fired.length - 1] as typeof next;
    assert.equal(next.hop, "plan");
    assert.equal(next.plan_attempts, 2, "the second kimi failure still has not switched models");
    // attempt 3 (qwen) also fails → the deterministic router is the floor
    const fake3 = fakeSupabase(seed());
    await runChainHop(fake3.db as never, env, { ...next, message_id: T_MSG, turn_id: `${T_THREAD}:${T_MSG}`, tenant_id: T_TENANT, thread_id: T_THREAD, user_message: ask, retrieved: [], hop_index: 2 });
    const last = fired[fired.length - 1] as { hop: string; schedule?: { capability: string }[] };
    assert.equal(last.hop, "source", "the router floor sources SOMETHING — a planner failure must not zero the registry");
    assert.equal(last.schedule![0].capability, "tonnage_search");
    const degradedWrites = [fake1, fake2, fake3].flatMap((f) => f.to("stage_outcomes")).filter((w) => ((w.row as { payload?: { degraded?: string } }).payload?.degraded));
    assert.equal(degradedWrites.length, 3, "every failed attempt persisted its degraded outcome (burned tokens and all)");
  } finally { restore(); }
});

test("X42.18(a): a SOURCE hop resumes from persisted outcomes — a double-fired hop never re-runs the call", async () => {
  const fired: unknown[] = [];
  const restore = stubFetch({ plan: GOOD_PLAN, reply: GOOD_REPLY, fired });
  try {
    const turnId = `${T_THREAD}:${T_MSG}`;
    const engineArgs = { qty_mt: 30000, load_port: "NLRTM", disch_port: "SGSIN", laycan_from: "2026-08-10", laycan_to: "2026-08-15" };
    const fake = fakeSupabase(chainTables({
      chat_messages: [{
        id: T_MSG, tenant_id: T_TENANT, thread_id: T_THREAD, role: "user",
        content: "30k rotterdam to singapore", outcome_ids: [], created_at: "2026-08-06T10:00:00.000Z",
      }] as never,
      stage_outcomes: [{
        id: "44444444-4444-4444-8444-444444444444", tenant_id: T_TENANT, thread_id: T_THREAD, kind: "candidate_set",
        payload: { turn_id: turnId, capability: "run_matching", args_hash: argsHash(engineArgs), result: { summary: "4 candidates", payload: {}, gaps: [], evidence_refs: [] } },
        created_at: "2026-08-06T10:01:00.000Z",
      }] as never,
    }));
    const r = await runChainHop(fake.db as never, { origin: "https://test", secret: "s" }, {
      tenant_id: T_TENANT, thread_id: T_THREAD, user_message: "30k rotterdam to singapore",
      hop: "source", turn_id: turnId, message_id: T_MSG,
      plan: { ask_type: "match_run", calls: [{ capability: "run_matching", args: engineArgs, why: "x" }], inferences: [], not_fetching: [], clarify: null, stretch: null },
      plan_outcome_id: "00000000-0000-4000-8000-0000000000aa",
      schedule: [{ capability: "run_matching", args: engineArgs, why: "x" }],
    });
    assert.equal(r.next, true);
    const next = fired[fired.length - 1] as { hop: string };
    assert.equal(next.hop, "compose", "the only call was already done — pack, then compose");
    // the pack names the RESUMED call, and no second candidate_set was written
    const packWrite = fake.to("stage_outcomes").find((w) => (w.row as { kind?: string }).kind === "context_pack");
    assert.ok(packWrite, "the context pack landed");
    const fields = ((packWrite!.row as { payload: { fields: { status: string; summary?: string }[] } }).payload.fields);
    assert.equal(fields[0].status, "reused");
    assert.equal(fields[0].summary, "4 candidates", "the resumed call's result rides the pack — not a re-run");
    assert.equal(fake.to("stage_outcomes").filter((w) => (w.row as { kind?: string }).kind === "candidate_set").length, 0, "no re-run");
  } finally { restore(); }
});

test("X42.18(a): the COMPOSE hop reconstructs from outcomes, persists the reply, and ends the chain idempotently", async () => {
  const fired: unknown[] = [];
  const restore = stubFetch({ plan: GOOD_PLAN, reply: GOOD_REPLY, fired });
  try {
    const turnId = `${T_THREAD}:${T_MSG}`;
    const mk = () => chainTables({
      chat_messages: [{
        id: T_MSG, tenant_id: T_TENANT, thread_id: T_THREAD, role: "user",
        content: "any supras?", outcome_ids: [], created_at: "2026-08-06T10:00:00.000Z",
      }] as never,
      stage_outcomes: [
        {
          id: "plan-1", tenant_id: T_TENANT, thread_id: T_THREAD, kind: "retrieval_plan",
          payload: { turn_id: turnId, ask_type: "tonnage_screening", calls: [{ capability: "tonnage_search", args: {}, why: null }], inferences: [], not_fetching: [], clarify: null, stretch: null, model: "moonshotai/kimi-k3", provider: "Moonshot AI", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cache_read_tokens: 0 } },
          created_at: "2026-08-06T10:01:00.000Z",
        },
        {
          id: "pack-1", tenant_id: T_TENANT, thread_id: T_THREAD, kind: "context_pack",
          payload: {
            turn_id: turnId, plan_outcome_id: "plan-1", ask_type: "tonnage_screening",
            fields: [{ capability: "tonnage_search", args_hash: "{}", args: {}, status: "ok", summary: "3 supras open east med", gaps: [], evidence_refs: [], outcome_id: null, result_payload: { vessels: ["A", "B", "C"] } }],
            gaps: [],
          },
          created_at: "2026-08-06T10:02:00.000Z",
        },
      ] as never,
    });
    const fake = fakeSupabase(mk());
    const r = await runChainHop(fake.db as never, { origin: "https://test", secret: "s" }, {
      tenant_id: T_TENANT, thread_id: T_THREAD, user_message: "any supras?",
      hop: "compose", turn_id: turnId, message_id: T_MSG,
      chain_started_at: new Date(Date.now() - 120_000).toISOString(),
    });
    assert.equal(r.terminal?.ok, true, "the reply persisted");
    assert.equal(fired.length, 0, "compose is terminal — nothing fired");
    const assistantWrite = fake.to("chat_messages").find((w) => (w.row as { role?: string }).role === "assistant");
    assert.ok(assistantWrite, "the reply is IN THE THREAD");
    assert.match((assistantWrite!.row as { content: string }).content, /three supras open/);
    assert.ok(!((assistantWrite!.row as { content: string }).content.startsWith("⚠")), "a sourced turn carries no banner");
    const usageWrite = fake.to("stage_outcomes").find((w) => (w.row as { kind?: string }).kind === "turn_usage");
    assert.ok(usageWrite, "the ledger row ends the chain");
    const up = (usageWrite!.row as { payload: Record<string, unknown> }).payload;
    assert.equal(up.turn_id, turnId);
    assert.ok((up.chain as { hops: number; chain_ms: number }).hops >= 1, "/ops reads hops + wall time");

    // a double-fired compose finds the ledger row and stops — never a second reply
    const fake2 = fakeSupabase(chainTables({
      chat_messages: [{
        id: T_MSG, tenant_id: T_TENANT, thread_id: T_THREAD, role: "user",
        content: "any supras?", outcome_ids: [], created_at: "2026-08-06T10:00:00.000Z",
      }] as never,
      stage_outcomes: [
        {
          id: "plan-1", tenant_id: T_TENANT, thread_id: T_THREAD, kind: "retrieval_plan",
          payload: { turn_id: turnId, ask_type: "tonnage_screening", calls: [], inferences: [], not_fetching: [], clarify: null, stretch: null, model: "moonshotai/kimi-k3" },
          created_at: "2026-08-06T10:01:00.000Z",
        },
        {
          id: "tu-1", tenant_id: T_TENANT, thread_id: T_THREAD, kind: "turn_usage",
          payload: { turn_id: turnId, billed_tokens: { total_tokens: 30 } }, created_at: "2026-08-06T10:03:00.000Z",
        },
      ] as never,
    }));
    const r2 = await runChainHop(fake2.db as never, { origin: "https://test", secret: "s" }, {
      tenant_id: T_TENANT, thread_id: T_THREAD, user_message: "any supras?",
      hop: "compose", turn_id: turnId, message_id: T_MSG,
    });
    assert.equal(r2.terminal?.ok, true);
    assert.match(r2.label, /already composed/);
    assert.equal(fake2.to("chat_messages").filter((w) => (w.row as { role?: string }).role === "assistant").length, 0);
  } finally { restore(); }
});

test("X42.18(c): a degraded chain composes memory-only WITH the banner and the ops row", async () => {
  const fired: unknown[] = [];
  const restore = stubFetch({ plan: GOOD_PLAN, reply: GOOD_REPLY, fired });
  try {
    const turnId = `${T_THREAD}:${T_MSG}`;
    const fake = fakeSupabase(chainTables({
      chat_messages: [{
        id: T_MSG, tenant_id: T_TENANT, thread_id: T_THREAD, role: "user",
        content: "any supras?", outcome_ids: [], created_at: "2026-08-06T10:00:00.000Z",
      }] as never,
      stage_outcomes: [{
        id: "plan-d", tenant_id: T_TENANT, thread_id: T_THREAD, kind: "retrieval_plan",
        payload: { turn_id: turnId, degraded: "planner ladder exhausted — attempt 3 (qwen/qwen3.8-max): upstream 500", attempt: 3 },
        created_at: "2026-08-06T10:01:00.000Z",
      }] as never,
    }));
    const r = await runChainHop(fake.db as never, { origin: "https://test", secret: "s" }, {
      tenant_id: T_TENANT, thread_id: T_THREAD, user_message: "any supras?",
      hop: "compose", turn_id: turnId, message_id: T_MSG,
    });
    assert.equal(r.terminal?.degraded, true);
    const assistantWrite = fake.to("chat_messages").find((w) => (w.row as { role?: string }).role === "assistant");
    assert.ok((assistantWrite!.row as { content: string }).content.startsWith("⚠ sourcing failed:"), "the banner is IN THE THREAD, not a swallowed warning");
    assert.match((assistantWrite!.row as { content: string }).content, /conversation memory only/);
    const incident = fake.to("ops_incidents").find((w) => ((w.row as { detector?: string }).detector) === "copilot_turn_degraded");
    assert.ok(incident, "the degrade is an ops fact now — the rate detector's paging rides worker_runs beside it");
  } finally { restore(); }
});

test("X42.18(a): the 15-minute deadline is a VISIBLE failure in the thread, never a silent stall", async () => {
  const fired: unknown[] = [];
  const restore = stubFetch({ plan: GOOD_PLAN, reply: GOOD_REPLY, fired });
  try {
    const fake = fakeSupabase(chainTables());
    const r = await runChainHop(fake.db as never, { origin: "https://test", secret: "s" }, {
      tenant_id: T_TENANT, thread_id: T_THREAD, user_message: "any supras?", hop: "source",
      turn_id: `${T_THREAD}:${T_MSG}`, message_id: T_MSG,
      deadline_at: new Date(Date.now() - 1_000).toISOString(),
    });
    assert.equal(r.terminal?.ok, false);
    assert.equal(fired.length, 0, "a dead chain fires nothing");
    const assistantWrite = fake.to("chat_messages").find((w) => (w.row as { role?: string }).role === "assistant");
    assert.match((assistantWrite!.row as { content: string }).content, /deadline/, "named in the thread");
    const incident = fake.to("ops_incidents").find((w) => ((w.row as { detector?: string }).detector) === "copilot_chain");
    assert.ok(incident, "and on the ops ledger");
  } finally { restore(); }
});

test("X42.18: the constants and the wiring pins", () => {
  assert.equal(CHAIN_DEADLINE_MS, 15 * 60_000, "Artem's ~15 min turn deadline");
  assert.equal(CHAIN_PLANNER_TIMEOUT_MS, 240_000, "the generous per-hop planner budget");
  const workerSrc = readFileSync(new URL("../app/api/workers/chat-turn/route.ts", import.meta.url), "utf8");
  assert.ok(workerSrc.includes("failed: r.terminal == null ? null"), "intermediate hops are excluded from the degrade rate — the detector reads TURNS, not hops");
  const proxySrc = readFileSync(new URL("../app/api/chat/turn/route.ts", import.meta.url), "utf8");
  assert.ok(proxySrc.includes("AbortSignal.timeout(5_000)"), "the proxy dispatches with the 5 s confirm doctrine");
  assert.ok(proxySrc.includes('status: "accepted"'), "202 is the contract — the reply lands in the thread when the chain completes");
  const historySrc = readFileSync(new URL("../app/api/chat/history/route.ts", import.meta.url), "utf8");
  assert.ok(historySrc.includes("turn_progress"), "the hop trail is on the history response");
  const registrySrc = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
  assert.ok(registrySrc.includes('from("declared_opens")'), "X42.18(d): the desk's declared opens joined the read plane");
  assert.ok(registrySrc.includes('.eq("tenant_id", ctx.tenantId)'), "explicit tenant filter — the worker path is service-role");
});

test("X42.18(a): reconstructSourcing appends the revision's pack — the first plan stays citable", () => {
  const turnId = "t:m";
  const outcomes = [
    { id: "p1", kind: "retrieval_plan", payload: { turn_id: turnId, ask_type: "match_run", calls: [{ capability: "run_matching", args: {}, why: null }], inferences: [], not_fetching: [], clarify: null, stretch: null, model: "moonshotai/kimi-k3" }, created_at: "2026-08-06T10:00:00.000Z" },
    { id: "pk1", kind: "context_pack", payload: { turn_id: turnId, plan_outcome_id: "p1", fields: [{ capability: "run_matching", args_hash: "{}", args: {}, status: "error", summary: "timed out", gaps: [], evidence_refs: [], outcome_id: null }] }, created_at: "2026-08-06T10:01:00.000Z" },
    { id: "p2", kind: "retrieval_plan", payload: { turn_id: turnId, ask_type: "tonnage_screening", calls: [{ capability: "tonnage_search", args: {}, why: null }], inferences: [], not_fetching: [], clarify: null, stretch: null, model: "qwen/qwen3.8-max", replanned_from: "p1" }, created_at: "2026-08-06T10:02:00.000Z" },
    { id: "pk2", kind: "context_pack", payload: { turn_id: turnId, plan_outcome_id: "p2", fields: [{ capability: "tonnage_search", args_hash: "{}", args: {}, status: "ok", summary: "2 vessels", gaps: [], evidence_refs: [], outcome_id: null, result_payload: {} }] }, created_at: "2026-08-06T10:03:00.000Z" },
  ] as never;
  const s = reconstructSourcing(outcomes, { plan_model_id: null } as never);
  assert.ok(s, "reconstructed");
  assert.equal(s!.planOutcomeId, "p2", "the revision is the operative plan");
  assert.equal(s!.replanned, true);
  assert.equal(s!.results.length, 2, "first plan's error AND the revision's result — appended, never replaced");
  assert.deepEqual(s!.outcomeIds, ["p1", "pk1", "p2", "pk2"], "every id stays citable (round-1 HIGH)");
  assert.equal(s!.retrieved.length, 2, "the error is named in the window beside the result (X12.2 step 5)");
});
