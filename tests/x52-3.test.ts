/**
 * X52.3 — the one live security hole in the 2026-08-23 ground-truth audit:
 * `chat-turn` and `loop-run` handed `supabaseAdmin()` (service_role —
 * BYPASSRLS) to capability handlers whose reads rely on RLS and on
 * security_invoker views (`open_tonnage_current` among them). Every
 * worker-side turn read the whole pool across tenants.
 *
 * The fix: capability execution runs on `lib/tenant-db.ts`'s client — an
 * anon-key PostgREST client carrying a server-minted HS256 token with the
 * 0066 hook's claims (`role: authenticated`, `tenant_id`). The control plane
 * (turn markers, the outcome ledger, loop state) keeps the service client:
 * those writes carry explicit tenant filters and 0119 makes the loop tables
 * service-only by design.
 *
 * What is pinned here:
 *   1. the minted token — real HS256 signature, the hook's claims, bounded ttl;
 *   2. client construction — anon key, tenant bearer, fail-closed, NEVER the
 *      service role (the read-auth-boundary precedent: that exact mutation
 *      once served every tenant's rows platform-wide);
 *   3. the two-tenant fixture, BEHAVIORAL, through both changed paths — a
 *      worker-side turn/loop for tenant A returns zero tenant-B rows, and the
 *      unscoped control-plane client never touches the RLS-reliant view;
 *   4. the wiring pins (a revert to `db` at the seam fails these);
 *   5. migration 0120 — the three definer revokes, idempotent, chunk parity.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

import { runChainHop } from "../lib/chat/chain";
import { runLoopHop } from "../lib/copilot/loop/run";
import { mintTenantToken } from "../lib/tenant-db";
import { fakeSupabase, type FakeRows, type FakeDb } from "./fake-supabase";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { LoopTurn } from "../lib/copilot/loop/types";

/* ────────────────────────── the two-tenant fixture ────────────────────────── */

const T_A = "aaaaaaaa-1111-4111-8111-111111111111";
const T_B = "bbbbbbbb-2222-4222-8222-222222222222";
const T_THREAD = "22222222-2222-4222-8222-222222222222";
const T_MSG = "33333333-3333-4333-8333-333333333333";
const T_LOOP = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-08-23T10:00:00.000Z");

/** tenant A's world — what RLS makes visible to a client scoped to T_A. */
const A_TONNAGE = {
  subject_key: "imo:9000001", imo: 9000001, vessel_name: "MV ALPHA A",
  vessel_class: "supramax", dwt: 56000, window_from: "2026-08-25",
  last_seen_at: "2026-08-23T08:00:00.000Z", combined_confidence: 0.9, n_evidence: 2,
};
/** tenant B's row — the poison. If a capability ever reads it through the
 *  control-plane client, it lands in the turn's payload and a pin below fires. */
const B_TONNAGE = {
  subject_key: "imo:9000002", imo: 9000002, vessel_name: "MV BETA B",
  vessel_class: "supramax", dwt: 58000, window_from: "2026-08-26",
  last_seen_at: "2026-08-23T09:00:00.000Z", combined_confidence: 0.8, n_evidence: 1,
};

const THREAD_A = {
  id: T_THREAD, tenant_id: T_A, desk_id: null, title: null,
  kind: "adhoc", linked_refs: {}, archived_at: null,
  created_at: "2026-08-06T00:00:00.000Z",
};

/** The control plane's tables (service client). open_tonnage_current is
 *  seeded with TENANT B's row deliberately: the fake honors explicit filters
 *  only, so any read of the view through THIS client leaks B — exactly the
 *  pre-fix behavior these tests pin against. */
function controlPlaneTables(): FakeRows {
  return {
    chat_threads: [THREAD_A],
    chat_messages: [{
      id: T_MSG, tenant_id: T_A, thread_id: T_THREAD, role: "user",
      content: "any supras open?", outcome_ids: [], created_at: "2026-08-06T10:00:00.000Z",
    }],
    thread_state: [],
    stage_outcomes: [],
    client_profiles: [],
    chat_assemblies: [],
    ops_incidents: [],
    audit_log: [],
    resolution_loops: [],
    loop_steps: [],
    open_tonnage_current: [B_TONNAGE],
  } as unknown as FakeRows;
}

/** The scoped client's world: RLS makes it tenant A's rows ONLY. */
function tenantAWorld(): FakeRows {
  return {
    chat_threads: [THREAD_A],
    open_tonnage_current: [A_TONNAGE],
    evidence: [],
    declared_opens: [],
    market_tonnage: [],
    port_calls: [],
    vessel_positions: [],
    vessels: [],
    vessel_ownership: [],
  } as unknown as FakeRows;
}

/** fetch stub: the chain re-fire is captured, nothing else is reachable. */
function stubDispatch(fired: unknown[]) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    if (String(url).includes("/api/workers/chat-turn")) {
      fired.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  return () => { globalThis.fetch = real; };
}

/* ─────────────────────── 1. the minted token ─────────────────────── */

const TEST_SECRET = "x52-3-test-jwt-secret";

function verifyHs256(token: string, secret: string): Record<string, unknown> {
  const [h, p, sig] = token.split(".");
  const expected = createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  assert.equal(sig, expected, "the signature must verify under the project JWT secret — PostgREST rejects anything else");
  return JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
}

test("X52.3: the worker token carries the 0066 hook's claims — authenticated role + tenant_id", () => {
  const claims = verifyHs256(mintTenantToken(T_A, TEST_SECRET, Date.parse("2026-08-23T10:00:00Z")), TEST_SECRET);
  assert.equal(claims.role, "authenticated", "read policies key on auth.role() = 'authenticated' (0052/0061) — service_role would bypass RLS again, anon would see less than the desk");
  assert.equal(claims.tenant_id, T_A, "0001 current_tenant_id() reads exactly this claim");
  assert.equal(claims.iss, "supabase");
  assert.equal((claims.exp as number) - (claims.iat as number), 900, "bounded — one hop's life plus headroom, never a long-lived credential");
});

test("X52.3: a token signed with the WRONG secret does not verify — the boundary is the signature", () => {
  const token = mintTenantToken(T_A, TEST_SECRET);
  const [h, p, sig] = token.split(".");
  const forged = createHmac("sha256", "not-the-project-secret").update(`${h}.${p}`).digest("base64url");
  assert.notEqual(sig, forged, "an attacker without the JWT secret cannot mint a tenant claim — this is what a bare header/GUC scheme cannot say");
});

test("X52.3: a malformed tenant_id is refused at construction", () => {
  assert.throws(() => mintTenantToken("tenant-a", TEST_SECRET), /uuid/);
  assert.throws(() => mintTenantToken(`" or 1=1 --`, TEST_SECRET), /uuid/);
});

/* ─────────────────────── 2. client construction ─────────────────────── */

const req = createRequire(import.meta.url);

interface Captured { url?: string; key?: string; opts?: { global?: { headers?: Record<string, string> } } }

function loadTenantDb(env: Record<string, string | undefined>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of ["SUPABASE_URL", "SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_JWT_SECRET"]) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
  }
  const cap: Captured = {};
  let constructions = 0;
  const id = req.resolve("@supabase/supabase-js");
  const realModule = req.cache[id];
  req.cache[id] = {
    id, filename: id, path: id, loaded: true, children: [], paths: [],
    exports: {
      createClient: (url: string, key: string, o: unknown) => {
        constructions++;
        cap.url = url; cap.key = key; cap.opts = o as Captured["opts"];
        return { __stub: true };
      },
    },
  } as never;
  delete req.cache[req.resolve("../lib/tenant-db")];
  const mod = req("../lib/tenant-db") as { tenantScopedDb: (t: string) => unknown };
  const restore = () => {
    req.cache[id] = realModule;
    delete req.cache[req.resolve("../lib/tenant-db")];
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  };
  return { cap, tenantScopedDb: mod.tenantScopedDb, restore, built: () => constructions };
}

const FULL_ENV = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_ANON_KEY: "anon-key-aaa",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-key-sss",
  SUPABASE_JWT_SECRET: TEST_SECRET,
};

test("X52.3: the scoped client is built with the ANON key and the tenant bearer — never the service role", () => {
  const { cap, tenantScopedDb, restore } = loadTenantDb({ ...FULL_ENV });
  try {
    tenantScopedDb(T_A);
    assert.equal(cap.key, "anon-key-aaa", "RLS is the tenant boundary; the service role has none");
    assert.notEqual(cap.key, "service-role-key-sss");
    const auth = cap.opts?.global?.headers?.Authorization ?? "";
    assert.ok(auth.startsWith("Bearer "), "the tenant token rides the Authorization header, as the desk's own token does in read-auth");
    const claims = verifyHs256(auth.slice(7), TEST_SECRET);
    assert.equal(claims.tenant_id, T_A);
    assert.equal(claims.role, "authenticated");
  } finally { restore(); }
});

test("X52.3: no JWT secret → fail closed, no client built, NO service-role fallback", () => {
  const { cap, tenantScopedDb, restore, built } = loadTenantDb({
    SUPABASE_URL: FULL_ENV.SUPABASE_URL,
    SUPABASE_ANON_KEY: FULL_ENV.SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: FULL_ENV.SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_JWT_SECRET: undefined,
  });
  try {
    assert.throws(() => tenantScopedDb(T_A), /SUPABASE_JWT_SECRET/);
    assert.equal(built(), 0, "the fallback IS the hole — nothing may be constructed when scoping is impossible");
    assert.equal(cap.key, undefined);
  } finally { restore(); }
});

/* ─────────────────────── 3. the two-tenant pin — chat-turn ─────────────────────── */

test("X52.3: a worker-side SOURCE hop for tenant A runs capabilities on the tenant-scoped client — zero tenant-B rows", async () => {
  const fired: unknown[] = [];
  const restoreFetch = stubDispatch(fired);
  const admin = fakeSupabase(controlPlaneTables());
  const scoped = fakeSupabase(tenantAWorld());
  const scopedCalls: string[] = [];
  const scopedFactory = (tenantId: string): SupabaseClient => {
    scopedCalls.push(tenantId);
    return scoped.db;
  };
  try {
    const r = await runChainHop(admin.db as never, { origin: "https://test", secret: "s" }, {
      tenant_id: T_A, thread_id: T_THREAD, user_message: "any supras open?",
      hop: "source", turn_id: `${T_THREAD}:${T_MSG}`, message_id: T_MSG,
      plan: { ask_type: "tonnage_screening", calls: [{ capability: "tonnage_search", args: {}, why: "the ask" }], inferences: [], not_fetching: [], clarify: null, stretch: null },
      plan_outcome_id: "00000000-0000-4000-8000-0000000000aa",
      schedule: [{ capability: "tonnage_search", args: {}, why: "the ask" }],
    }, { scopedDb: scopedFactory });
    assert.equal(r.next, true, "the slice ran and fired the compose hop");

    // the client was scoped to the TURN's tenant — the server-side one
    assert.deepEqual(scopedCalls, [T_A], "exactly one scoped client, for the turn's own tenant");

    // THE pin: the RLS-reliant view was read through the scoped client, and
    // NEVER through the control-plane client (where the fake would leak B)
    assert.ok(scoped.reads.some((r2) => r2.table === "open_tonnage_current"), "the capability read the view through the scoped client");
    assert.ok(!admin.reads.some((r2) => r2.table === "open_tonnage_current"), "the service client must never serve a capability read — that was the hole");

    // the result the turn carries: tenant A's row, zero tenant-B rows
    const next = fired[0] as { accum: { capability: string; status: string; result?: { payload: { vessels?: { vessel?: string }[] } } }[] };
    const ts = next.accum.find((c) => c.capability === "tonnage_search");
    assert.equal(ts?.status, "ok");
    const vessels = ts?.result?.payload.vessels ?? [];
    assert.deepEqual(vessels.map((v) => v.vessel), ["MV ALPHA A"], "tenant A's position came back");
    assert.ok(!JSON.stringify(next.accum).includes("MV BETA B"), "zero tenant-B rows through the changed path");

    // the control plane stayed on the passed db: the per-hop marker was stamped there
    assert.ok(admin.to("chat_threads").some((w) => (w.row as { turn_marker?: { hop?: string } }).turn_marker?.hop === "source"), "markers stay service-side (explicit tenant filter)");
    // and the context pack landed on the control plane with the scoped result inside
    const pack = admin.to("stage_outcomes").find((w) => (w.row as { kind?: string }).kind === "context_pack");
    assert.ok(pack, "the pack persists on the outcome ledger");
    assert.ok(!JSON.stringify(pack!.row).includes("MV BETA B"), "the ledger holds no tenant-B row either");
  } finally { restoreFetch(); }
});

test("X52.3: the seam defaults to the real constructor — no test double, no env, and the hop fails LOUD rather than falling back to the service role", async () => {
  const saved = process.env.SUPABASE_JWT_SECRET;
  delete process.env.SUPABASE_JWT_SECRET;
  const admin = fakeSupabase(controlPlaneTables());
  try {
    await assert.rejects(
      runChainHop(admin.db as never, { origin: "https://test", secret: "s" }, {
        tenant_id: T_A, thread_id: T_THREAD, user_message: "any supras open?",
        hop: "source", turn_id: `${T_THREAD}:${T_MSG}`, message_id: T_MSG,
        plan: { ask_type: "tonnage_screening", calls: [{ capability: "tonnage_search", args: {}, why: "x" }], inferences: [], not_fetching: [], clarify: null, stretch: null },
        plan_outcome_id: "00000000-0000-4000-8000-0000000000aa",
        schedule: [{ capability: "tonnage_search", args: {}, why: "x" }],
      }),
      /SUPABASE_JWT_SECRET/,
      "missing configuration is a named failure (the route marks the turn failed) — never a silent service-role read",
    );
    assert.ok(!admin.reads.some((r) => r.table === "open_tonnage_current"), "nothing was read cross-tenant while failing");
  } finally {
    if (saved === undefined) delete process.env.SUPABASE_JWT_SECRET; else process.env.SUPABASE_JWT_SECRET = saved;
  }
});

/* ─────────────────────── 3b. the two-tenant pin — loop-run ─────────────────────── */

test("X52.3: a loop hop for tenant A's loop runs commissioned instruments on the tenant-scoped client", async () => {
  const admin = fakeSupabase({
    ...controlPlaneTables(),
    resolution_loops: [{
      id: T_LOOP, tenant_id: T_A, thread_id: T_THREAD, cargo_order_id: null,
      seat: "charterer", goal: "any supras open?", pattern: null, status: "running",
      step_n: 0, budgets: null, spent: null,
      wake_at: null, wake_event: null, wake_ref: null, parked_reason: null,
      deadline_at: "2026-08-24T10:00:00.000Z", exit: null, exit_note: null,
      created_at: "2026-08-23T09:55:00.000Z",
    }],
  } as unknown as FakeRows);
  const scoped = fakeSupabase(tenantAWorld());
  const scopedCalls: string[] = [];
  const scopedFactory = (tenantId: string): SupabaseClient => {
    scopedCalls.push(tenantId);
    return scoped.db;
  };

  // the scripted seat: commission tonnage_search once, then park
  const turns: LoopTurn[] = [
    { narration: "sourcing the pool", action: "call", reasoning: "need the open tonnage", calls: [{ capability: "tonnage_search", args: {}, why: "the goal", est_price: "free" }] },
    { narration: "holding for the desk", action: "park", reasoning: "enough held", park: { why: "waiting on the desk", wake_after_minutes: 10 } },
  ];
  let planCalls = 0;
  const planPort = async () => {
    const t = turns[planCalls++];
    assert.ok(t, `the seat was asked for turn ${planCalls}, which the script does not define`);
    return { turn: t, tokens: 100 };
  };

  const result = await runLoopHop(admin.db as never, T_LOOP, {
    now: () => NOW,
    hopDeadlineAt: NOW.getTime() + 280_000,
    planPort,
    capabilityDb: scopedFactory,
    fireNext: async () => ({ dispatched: true, detail: "test" }),
  });
  assert.equal(result.exit, "parked");

  // the tenant came from the loop ROW (loaded server-side), not from any hop body
  assert.deepEqual(scopedCalls, [T_A]);
  assert.ok(scoped.reads.some((r) => r.table === "open_tonnage_current"), "the instrument read the view through the scoped client");
  assert.ok(!admin.reads.some((r) => r.table === "open_tonnage_current"), "the loop's service client never served an instrument read");

  // the persisted transcript (loop_steps rides the service client — 0119 makes
  // those writes service-only) carries tenant A's row and zero tenant-B rows
  const actStep = admin.to("loop_steps").find((w) => (w.row as { capability?: string }).capability === "tonnage_search");
  assert.ok(actStep, "the instrument's step is on the durable transcript");
  assert.match(JSON.stringify(actStep!.row), /MV ALPHA A/);
  assert.ok(!JSON.stringify(admin.to("loop_steps").map((w) => w.row)).includes("MV BETA B"), "zero tenant-B rows in the run's transcript");
});

/* ─────────────────────── 4. the wiring pins ─────────────────────── */

const chainSrc = readFileSync(new URL("../lib/chat/chain.ts", import.meta.url), "utf8");
const runSrc = readFileSync(new URL("../lib/copilot/loop/run.ts", import.meta.url), "utf8");
const loopRunRouteSrc = readFileSync(new URL("../app/api/workers/loop-run/route.ts", import.meta.url), "utf8");
const tenantDbSrc = readFileSync(new URL("../lib/tenant-db.ts", import.meta.url), "utf8");
const chatTurnRouteSrc = readFileSync(new URL("../app/api/workers/chat-turn/route.ts", import.meta.url), "utf8");

test("X52.3: the chain's capability seam is the scoped client — the passed db cannot reach executeCapabilityCall", () => {
  assert.ok(!/callEnv\s*=\s*\{\s*db\b/.test(chainSrc), "the regression shape: the hop's db handed straight to capability execution");
  assert.ok(chainSrc.includes("executeCapabilityCall({ db: capabilityDb(), ...callEnv }, call)"), "the seam, verbatim");
  assert.ok(chainSrc.includes("(deps?.scopedDb ?? tenantScopedDb)(body.tenant_id)"), "default construction is the tenant-scoped client, never the admin handle");
});

test("X52.3: the loop engine's capability env is scoped from the loop row's tenant, constructed at the route", () => {
  assert.ok(runSrc.includes("(opts?.capabilityDb ?? tenantScopedDb)(loop.tenant_id)"), "the engine scopes from the server-loaded loop row");
  assert.ok(!/buildExecuteEnv\(db,/.test(runSrc), "the regression shape: the state-ledger db handed to capability execution");
  assert.ok(loopRunRouteSrc.includes("capabilityDb: tenantScopedDb"), "the construction lives at the edge, not inside the engine");
  // the chat-turn worker rides runChainHop's default seam — its docstring must not promise the old boundary
  assert.ok(chatTurnRouteSrc.includes("X52.3") && chatTurnRouteSrc.includes("lib/tenant-db.ts"), "the route documents the new boundary");
});

test("X52.3: tenant-db is fail-closed and never names the service role as a fallback", () => {
  assert.ok(tenantDbSrc.includes('role: "authenticated"'), "the minted claims");
  assert.ok(!/SUPABASE_SERVICE_ROLE_KEY/.test(tenantDbSrc), "the service key has no path into this module at all");
});

/* ─────────────────────── 5. migration 0120 ─────────────────────── */

const mig = readFileSync(new URL("../supabase/migrations/0120_revoke_definer_exec.sql", import.meta.url), "utf8");

test("X52.3: 0120 revokes EXECUTE on the three definer functions from anon/authenticated (and PUBLIC)", () => {
  for (const fn of ["audit_log_chain", "map_outbound_release_stuck", "rls_auto_enable"]) {
    assert.ok(mig.includes(`'${fn}'`), `names ${fn}`);
  }
  assert.ok(/revoke execute on function %s from anon, authenticated, public/.test(mig), "the revoke — PUBLIC included, or anon inherits the default grant and the advisor keeps firing");
  // exact signatures by construction: the catalog resolves whatever is
  // actually installed (the two live-only functions have no tracked migration)
  assert.ok(/from pg_proc p/.test(mig) && /fn\.func_oid::regprocedure/.test(mig), "identity signatures come from the catalog");
  // idempotent: a no-op where a function is absent, and revoke itself is idempotent
  assert.ok(/do \$\$/.test(mig), "catalog-guarded — re-runnable on a migrations-only database");
  assert.ok(mig.includes("X52.3"), "provenance");
  assert.ok(/notify pgrst, 'reload schema';/.test(mig), "the schema-cache reload");
});

test("X52.3: the apply-chunks copy is byte-identical", () => {
  const chunk = readFileSync(new URL("../supabase/apply-chunks/0120_revoke_definer_exec.sql", import.meta.url), "utf8");
  assert.equal(chunk, mig);
});

test("X52.3: the grants are verified in verify-applied.sql (the SOW's acceptance hook)", () => {
  const verify = readFileSync(new URL("../supabase/verify-applied.sql", import.meta.url), "utf8");
  assert.ok(verify.includes("has_function_privilege('anon', p.oid, 'EXECUTE')"), "the effective-privilege check, not a grant-listing that PUBLIC inheritance defeats");
  for (const fn of ["audit_log_chain", "map_outbound_release_stuck", "rls_auto_enable"]) {
    assert.ok(verify.includes(`'${fn}'`), `verify-applied names ${fn}`);
  }
});
