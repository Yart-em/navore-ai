/**
 * X27.6 — the connect hook: on creation_success/sync_success the platform
 * runs backfill → mine → resolve automatically. One bounded slice per
 * invocation, chained over HTTP; deduped at the start; every transition
 * audited; dispatch failures named, never silent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CASCADE_MAX_DEPTH,
  CASCADE_RESOLVE_LIMIT,
  runConnectCascade,
  triggerConnectCascade,
  type CascadeRunners,
} from "../lib/backfill/connect-cascade";
import { isSuccess } from "../lib/unipile-connect";
import type { BackfillStats } from "../lib/backfill/unipile-history";
import type { MineStats } from "../lib/mining/mine";
import type { ResolveStats } from "../lib/mining/resolve";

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
      for (const m of ["eq", "neq", "is", "in", "not", "order", "limit", "select", "or", "gt", "gte", "lt", "lte", "like"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "limit", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      const filtered = () =>
        rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "gte") return String(r[col] ?? "") >= String(v);
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          return true;
        }));
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: filtered(), error: null }).then(ok);
      return b;
    },
  };
  return { client, ops };
}

const backfillStats = (over: Partial<BackfillStats>): BackfillStats => ({
  account_id: "acc-1", pages: 1, events_seen: 100, ingested: 96, duplicates: 4,
  unassigned: 0, errors: [], reached_since: false, ...over,
});
const mineStats = (over: Partial<MineStats>): MineStats => ({ messages_scanned: 0, survivors: 0, model_calls: 0, ...over } as MineStats);
const resolveStats = (over: Partial<ResolveStats>): ResolveStats => ({ candidates: 0, resolved: 0, model_calls: 0, ...over } as ResolveStats);

function harness(opts: {
  account?: Record<string, unknown> | null;
  auditRows?: Record<string, unknown>[];
  runners?: Partial<CascadeRunners>;
  fetchImpl?: typeof fetch;
}) {
  const accountRow = opts.account === undefined || opts.account !== null
    ? { provider: "unipile", provider_account_id: "acc-1", tenant_id: "t-1", status: "active", ...(opts.account ?? {}) }
    : null;
  const db = fakeDb({
    channel_accounts: accountRow ? [accountRow] : [],
    audit_log: opts.auditRows ?? [],
  });
  const audits: { actor: string; tool_call: Record<string, unknown> }[] = [];
  const fetches: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: typeof fetch = opts.fetchImpl ?? ((url, init) => {
    fetches.push({ url: String(url), body: JSON.parse(String((init as RequestInit).body)) as Record<string, unknown> });
    return Promise.resolve(new Response("{}", { status: 200 }));
  });
  const runners: CascadeRunners = {
    backfill: () => Promise.resolve(backfillStats({ reached_since: true })),
    mine: () => Promise.resolve(mineStats({})),
    extract: () => Promise.resolve({ claimed: 0, evidence_written: 0, held_unmined: 0, queue_empty: true } as never),
    graph: () => Promise.resolve({ evidence_scanned: 0, links_written: 0, links_refreshed: 0 } as never),
    resolve: () => Promise.resolve(resolveStats({})),
    ...opts.runners,
  };
  const audit = (_db: never, actor: string, toolCall: Record<string, unknown>) => {
    audits.push({ actor, tool_call: toolCall });
    return Promise.resolve();
  };
  const run = (over: Record<string, unknown> = {}) =>
    runConnectCascade(db.client as never, {
      accountId: "acc-1", origin: "https://app.example", secret: "s3cret",
      fetchImpl, runners, audit: audit as never, ...over,
    });
  return { db, audits, fetches, run };
}

const NOW = "2026-08-05T15:00:00.000Z";

test("X27.6: backfill chains to ITSELF until reached_since, then to mine — run_id and depth carried", async () => {
  const h = harness({ runners: { backfill: () => Promise.resolve(backfillStats({ reached_since: false, ingested: 96 })) } });
  const s = await h.run({ now: () => new Date(NOW) });
  assert.equal(s.stage, "backfill");
  assert.equal(s.chained, "backfill", "more pages — the chain continues the same stage");
  assert.equal(s.interrupted, null);
  assert.equal(h.fetches.length, 1);
  assert.equal(h.fetches[0].url, "https://app.example/api/workers/connect-cascade");
  assert.equal(h.fetches[0].body.stage, "backfill");
  assert.equal(h.fetches[0].body.depth, 1);
  assert.equal(h.fetches[0].body.run_id, s.run_id);
  assert.equal(h.fetches[0].body.account_id, "acc-1");
  // reached_since flips the chain to mine
  const h2 = harness({ runners: { backfill: () => Promise.resolve(backfillStats({ reached_since: true })) } });
  const s2 = await h2.run({ stage: "backfill", runId: s.run_id, depth: 1, now: () => new Date(NOW) });
  assert.equal(s2.chained, "mine");
  assert.ok(h2.audits.some((a) => a.actor.endsWith(".stage") && a.tool_call.next === "mine"), "the transition is on the ledger");
});

test("X27.6/X42.13: mine → extract → graph → resolve, the whole chain in order", async () => {
  const h = harness({ runners: { mine: () => Promise.resolve(mineStats({ messages_scanned: 120, survivors: 9 })) } });
  const s = await h.run({ stage: "mine", runId: crypto.randomUUID(), depth: 3 });
  assert.equal(s.chained, "mine", "progress means the cursor has more");

  const h2 = harness({ runners: { mine: () => Promise.resolve(mineStats({ messages_scanned: 0 })) } });
  const s2 = await h2.run({ stage: "mine", runId: crypto.randomUUID(), depth: 4 });
  assert.equal(s2.chained, "extract", "a mined corpus hands to the gate/extract stage (X42.13) — mining judged every sender first");

  // extract chains while the queue has rows the budget didn't reach
  const hX = harness({ runners: { extract: () => Promise.resolve({ claimed: 80, evidence_written: 140, held_unmined: 12, queue_empty: false } as never) } });
  const sX = await hX.run({ stage: "extract", runId: crypto.randomUUID(), depth: 5 });
  assert.equal(sX.chained, "extract", "queue not empty — the digestion continues");
  assert.equal(sX.extract?.held_unmined, 12);
  const hX2 = harness({ runners: { extract: () => Promise.resolve({ claimed: 6, evidence_written: 11, held_unmined: 3, queue_empty: true } as never) } });
  const sX2 = await hX2.run({ stage: "extract", runId: crypto.randomUUID(), depth: 6 });
  assert.equal(sX2.chained, "graph", "an empty eligible queue hands to graph");

  // graph chains while evidence flows, then resolve
  const hG = harness({ runners: { graph: () => Promise.resolve({ evidence_scanned: 95, links_written: 40, links_refreshed: 9 } as never) } });
  const sG = await hG.run({ stage: "graph", runId: crypto.randomUUID(), depth: 7 });
  assert.equal(sG.chained, "graph");
  const hG2 = harness({ runners: { graph: () => Promise.resolve({ evidence_scanned: 0, links_written: 0, links_refreshed: 0 } as never) } });
  const sG2 = await hG2.run({ stage: "graph", runId: crypto.randomUUID(), depth: 8 });
  assert.equal(sG2.chained, "resolve");

  const h3 = harness({ runners: { resolve: () => Promise.resolve(resolveStats({ candidates: 30, resolved: CASCADE_RESOLVE_LIMIT })) } });
  const s3 = await h3.run({ stage: "resolve", runId: crypto.randomUUID(), depth: 9 });
  assert.equal(s3.chained, "resolve", "a full slice means more candidates are waiting");

  const h4 = harness({ runners: { resolve: () => Promise.resolve(resolveStats({ candidates: 7, resolved: 7 })) } });
  const s4 = await h4.run({ stage: "resolve", runId: crypto.randomUUID(), depth: 10 });
  assert.equal(s4.chained, null);
  assert.equal(s4.interrupted, null);
  assert.ok(h4.audits.some((a) => a.actor.endsWith(".completed")), "the cascade ends on the ledger");
});

test("X27.6: the depth cap interrupts loudly — a runaway chain is impossible", async () => {
  const h = harness({ runners: { backfill: () => Promise.resolve(backfillStats({ reached_since: false })) } });
  const s = await h.run({ stage: "backfill", runId: crypto.randomUUID(), depth: CASCADE_MAX_DEPTH - 1 });
  assert.equal(s.chained, null);
  assert.ok(s.interrupted?.includes("max depth"));
  assert.ok(h.audits.some((a) => a.actor.endsWith(".interrupted") && a.tool_call.reason === "max_depth"));
});

test("X27.6: only ACTIVE accounts cascade — a revoked connection asked us to stop reading", async () => {
  const h = harness({ account: { tenant_id: "t-1", status: "revoked" } });
  const s = await h.run();
  assert.ok(s.skipped?.includes("revoked"));
  assert.equal(h.fetches.length, 0);
  const h2 = harness({ account: null });
  const s2 = await h2.run();
  assert.ok(s2.skipped?.includes("unknown account"));
  assert.equal(h2.fetches.length, 0);
});

test("X27.6: a duplicate success notification inside the window is deduped; force overrides; the window expires", async () => {
  const recentStart = [{
    id: "a1", actor: "channel_account.connect_cascade.started", tenant_id: "t-1",
    created_at: "2026-08-05T14:50:00.000Z", tool_call: { provider_account_id: "acc-1" },
  }];
  const h = harness({ auditRows: recentStart });
  const s = await h.run({ now: () => new Date(NOW) });
  assert.ok(s.skipped?.includes("already started"), "Unipile notifies more than once — one chain per account per window");
  assert.equal(h.fetches.length, 0);

  const hForce = harness({ auditRows: recentStart });
  const sf = await hForce.run({ force: true, now: () => new Date(NOW) });
  assert.equal(sf.skipped, null, "force is the ops escape hatch");
  assert.ok(hForce.audits.some((a) => a.actor.endsWith(".started") && a.tool_call.forced === true), "the forced start is still ledgered");

  const otherAccount = [{
    id: "a2", actor: "channel_account.connect_cascade.started", tenant_id: "t-1",
    created_at: "2026-08-05T14:50:00.000Z", tool_call: { provider_account_id: "acc-OTHER" },
  }];
  const h2 = harness({ auditRows: otherAccount });
  assert.equal((await h2.run({ now: () => new Date(NOW) })).skipped, null, "another account's chain never blocks this one");

  const stale = [{ ...recentStart[0], created_at: "2026-08-05T14:00:00.000Z" }];
  const h3 = harness({ auditRows: stale });
  assert.equal((await h3.run({ now: () => new Date(NOW) })).skipped, null, "outside the 30m window a fresh cascade runs");
});

test("X27.6: a chain link that fails to dispatch is named and audited — never a silent drop", async () => {
  const fetchImpl = () => Promise.reject(new Error("getaddrinfo ENOTFOUND app.example"));
  const h = harness({ fetchImpl: fetchImpl as never });
  const s = await h.run();
  assert.equal(s.chained, null);
  assert.ok(s.interrupted?.includes("failed to dispatch"));
  assert.ok(h.audits.some((a) => a.actor.endsWith(".interrupted") && String(a.tool_call.reason).includes("ENOTFOUND")));
});

test("X27.6: the started row is written before any work, and a forced run is marked", async () => {
  const h = harness({});
  await h.run({ now: () => new Date(NOW) });
  assert.ok(h.audits.some((a) => a.actor.endsWith(".started") && a.tool_call.provider_account_id === "acc-1" && !("forced" in a.tool_call)));
});

test("X27.6 trigger: an answer means dispatched; a timeout means dispatched (doctrine); an error means NOT", async () => {
  const ok = await triggerConnectCascade({
    origin: "https://app.example", secret: "s", accountId: "acc-1",
    fetchImpl: () => Promise.resolve(new Response("{}", { status: 200 })) as never,
  });
  assert.equal(ok.dispatched, true);

  const aborted = await triggerConnectCascade({
    origin: "https://app.example", secret: "s", accountId: "acc-1",
    fetchImpl: () => Promise.reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })) as never,
  });
  assert.equal(aborted.dispatched, true, "timeout = the worker is running untethered (chat-turn doctrine)");

  const dead = await triggerConnectCascade({
    origin: "https://app.example", secret: "s", accountId: "acc-1",
    fetchImpl: () => Promise.reject(new Error("connect ECONNREFUSED")) as never,
  });
  assert.equal(dead.dispatched, false, "an immediate error means nothing was dispatched — the caller must know");
});

test("X27.6: the SOW's two named statuses pass the success gate", () => {
  assert.equal(isSuccess("CREATION_SUCCESS"), true);
  assert.equal(isSuccess("SYNC_SUCCESS"), true);
  assert.equal(isSuccess("creation_success"), true, "case-insensitive");
  assert.equal(isSuccess("CREATION_FAILED"), false, "the failure vocabulary still fails closed");
});
