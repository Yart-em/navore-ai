/**
 * X42.17 — the Navore MCP: desk rules in code (own-identities blocklist,
 * review buffer, no-reintroduction, WA shadow), the /api/mcp dispatch surface
 * (all 30 actions wired), the send worker honoring meta.send_after, and
 * extractThreadNow (thread-targeted resolve) behavior over a fake db.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OWN_IDENTITY_PHONES, REVIEW_BUFFER_MINUTES, checkReintroduction, isOwnIdentity, waShadowSuggested } from "../lib/mcp/rules";
import { extractThreadNow } from "../lib/pipeline/extract";

// the dispatch lives in lib/mcp/dispatch.ts (shared by both HTTP transports);
// app/api/mcp/route.ts is the thin wrapper — pinned below
const routeSrc = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
const jsonRouteSrc = readFileSync(new URL("../app/api/mcp/route.ts", import.meta.url), "utf8");
const sendSrc = readFileSync(new URL("../lib/outreach/send.ts", import.meta.url), "utf8");
const extractSrc = readFileSync(new URL("../lib/pipeline/extract.ts", import.meta.url), "utf8");
const serverSrc = readFileSync(new URL("../tools/mcp/server.ts", import.meta.url), "utf8");
const registrySrc = readFileSync(new URL("../lib/mcp/tools.ts", import.meta.url), "utf8");

/* ── desk rules, pure ── */

test("X42.17(c): the own-identities blocklist — phones digit-normalized, emails case-insensitive", () => {
  assert.ok(isOwnIdentity("+41 76 593 5703"), "formatted phone");
  assert.ok(isOwnIdentity("41765935703"), "bare digits");
  assert.ok(isOwnIdentity("Chartering@TheNavore.com"), "email case-folded");
  assert.ok(isOwnIdentity("artem@bunn.world"));
  assert.equal(isOwnIdentity("+41 79 000 0000"), false, "another Swiss number is not the desk");
  assert.equal(isOwnIdentity("someone@charterer.example"), false);
  assert.equal(isOwnIdentity("12345"), false, "too short to be a phone — never a false positive");
  assert.ok(OWN_IDENTITY_PHONES.has("41765935703"), "Artem's number is the pinned entry");
});

test("X42.17(c): the review buffer is 30 minutes, named once", () => {
  assert.equal(REVIEW_BUFFER_MINUTES, 30);
});

test("X42.17(c): no-reintroduction — history blocks a cold intro unless force_reason names why", () => {
  assert.deepEqual(checkReintroduction(0, null), { ok: true }, "no history — clean");
  const blocked = checkReintroduction(3, null);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.ok(blocked.reason.includes("3 prior"), "the reason names the count");
  assert.equal(checkReintroduction(3, "short").ok, false, "a throwaway reason is not a reason");
  assert.equal(checkReintroduction(3, "we agreed new terms yesterday").ok, true, "a named reason passes");
});

test("X42.17(c): WA-primary shadow — a contact holding a number gets the suggestion", () => {
  assert.equal(waShadowSuggested({ wa: [{ v: "+4179…" }] }), true);
  assert.equal(waShadowSuggested({ wa: [] }), false);
  assert.equal(waShadowSuggested(null), false);
  assert.equal(waShadowSuggested(undefined), false);
});

/* ── the dispatch surface, source-pinned ── */

const ACTIONS = [
  "lane_trigger", "lane_status", "orders", "matching_runs", "declared_opens", "vessel_graph", "contact_lookup",
  "reachability", "worker_health", "spend_readout", "outbound_queue", "queue_message", "cancel_message",
  "cancel_campaign", "cancel_order", "list_queue", "register_order", "match_opens", "upsert_contact", "upsert_company",
  "record_declared_open", "set_candidate_outcome", "attach_note", "estimate_voyage", "render_calc",
  "list_recent_inbound", "read_thread", "search_messages", "sync_source", "resolve_thread", "query_readonly",
  "vessel_position",
];

test("X42.17: every action is dispatched in the route AND registered as an MCP tool", () => {
  assert.ok(jsonRouteSrc.includes("runMcpAction"), "the JSON route delegates to the shared dispatch");
  for (const a of ACTIONS) {
    assert.ok(routeSrc.includes(`case "${a}"`), `route dispatches ${a}`);
    assert.ok(registrySrc.includes(`${a}: {`), `the shared registry defines ${a}`);
  }
  assert.ok(serverSrc.includes("Object.entries(MCP_TOOLS)"), "the stdio server registers from the shared registry (lib/mcp/tools)");
  // the unknown-action 400 lists the whole surface (the discovery path)
  const listBlock = routeSrc.slice(routeSrc.indexOf("unknown action"));
  for (const a of ACTIONS) assert.ok(listBlock.includes(`"${a}"`), `the 400 help lists ${a}`);
});

test("X42.17(c): queue_message wires the desk rules — blocklist, reintroduction check, buffer default", () => {
  const q = routeSrc.slice(routeSrc.indexOf('case "queue_message"'), routeSrc.indexOf('case "cancel_message"'));
  assert.ok(q.includes("isOwnIdentity(q.recipient)"), "hard own-identity refusal on the recipient");
  assert.ok(q.includes("checkReintroduction("), "thread-history check");
  assert.ok(q.includes("REVIEW_BUFFER_MINUTES * 60_000"), "send_after defaults to the review buffer");
  assert.ok(q.includes("waShadowSuggested("), "WA shadow suggestion on email");
  // X55.11: ONE status vocabulary — the row enters at "proposed", the state
  // /api/outreach/approve accepts. This pin used to assert "pending_approval"
  // — the no-transition state that made every MCP-queued draft a dead row.
  assert.ok(q.includes('"proposed"'), "nothing sends unapproved (F5) — the row waits on a human");
  assert.ok(!q.includes('"pending_approval"'), "the dead state is gone from the queue path (X55.11)");
});

test("X42.17(a): pacing constants are embedded in lane_trigger", () => {
  assert.ok(routeSrc.includes("PACE_TONNAGE_LANE_MS = 10 * 60_000"), "sequential tonnage-lane");
  assert.ok(routeSrc.includes("PACE_EXTRACT_DRAIN_MS = 5 * 60_000"), "single drain");
  assert.ok(routeSrc.includes("worker_runs"), "pacing reads the ledger, not a local clock");
});

test("X42.17(c): the send worker honors meta.send_after — the buffer is real, not decorative", () => {
  const claim = sendSrc.slice(sendSrc.indexOf('const WAVE_STAGGER_HOURS'), sendSrc.indexOf(".limit(limit * 2)"));
  assert.ok(claim.includes("meta->>send_after.is.null"), "rows without the key claim as before");
  assert.ok(claim.includes("meta->>send_after.lte."), "buffered rows wait for their time");
});

test("X42.17(g): estimate paths fail loud on FX and validate the full input", () => {
  assert.ok(routeSrc.includes("EstimateInputSchema.parse(p.input)"), "the trust boundary is the zod contract");
  assert.ok(routeSrc.includes("instanceof FxError"), "a missing/invalid dated rate is a 400, never an invented rate");
  assert.ok(routeSrc.includes("buildEstimatePdf(out"), "render_calc is the same engine output, server-rendered");
  assert.ok(routeSrc.includes("x: { canal: 0, warAp: 0, crewWar: 0, guards: 0, otherSec: 0 }"), "x zero-filled (the NaN trap)");
});

test("X42.17(h): resolve_thread bypasses the gate BY DESIGN and says so on the ledger", () => {
  assert.ok(extractSrc.includes("export async function extractThreadNow"), "the export the route calls");
  assert.ok(extractSrc.includes('"mcp:resolve_thread"'), "every gate-bypass is audited, explicable in one line");
  assert.ok(!extractSrc.slice(extractSrc.indexOf("extractThreadNow")).includes("admitSender"), "no gate on the desk-explicit path");
});

test("X42.17: query_readonly is a SELECT-only hatch — filter whitelist, cap, tenant, logged", () => {
  const q = routeSrc.slice(routeSrc.indexOf('case "query_readonly"'));
  assert.ok(q.includes('z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "is", "in", "like", "ilike"])'), "the op whitelist");
  assert.ok(q.includes("Math.min(Number(p.limit) || 50, 100)"), "the 100-row cap");
  assert.ok(q.includes('q.eq("tenant_id", tenantId)'), "tenant scoping when provided");
  assert.ok(q.includes('"mcp.query_readonly"'), "every hatch use is audit-logged — it flags a missing typed read");
  assert.ok(!q.includes(".insert(") && !q.includes(".update(") && !q.includes(".delete("), "no write path exists here");
});

/* ── extractThreadNow behavior (fake db) ── */

type Op = { op: string; table: string; payload?: unknown; filters: [string, string, unknown][] };
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const rec: Op = { op: "select", table, filters: [] };
      ops.push(rec);
      const rows = tables[table] ?? (tables[table] = []);
      const b: Record<string, unknown> = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "neq", "is", "in", "not", "order", "select", "or", "gt", "gte", "lt", "lte", "like", "ilike"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) rec.filters.push([m, String(a), c]); return chain(); };
      }
      b.limit = (n: number) => { limitN = n; return chain(); };
      b.range = () => chain(); // pagination is a no-op in the fake — the fake serves the whole table
      const filtered = () => {
        const out = rows.filter((r) => rec.filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          return true;
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.insert = (p: unknown) => { rec.op = "insert"; rec.payload = p; rows.push(p as never); return chain(); };
      b.update = (p: unknown) => { rec.op = "update"; rec.payload = p; return chain(); };
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: filtered(), error: null }).then(ok);
      return b;
    },
  };
  return { client, ops, tables };
}

test("X42.17(h): extractThreadNow on an empty thread scans nothing and still writes the audit", async () => {
  const { client, ops } = fakeDb({ messages: [] });
  const stats = await extractThreadNow(client as never, "t-1", "thread-xyz");
  assert.equal(stats.scanned, 0);
  assert.equal(stats.claimed, 0);
  const sel = ops.find((o) => o.table === "messages");
  assert.ok(sel, "the thread scan ran");
  assert.deepEqual(sel!.filters.find(([m, c]) => m === "eq" && c === "thread_ref"), ["eq", "thread_ref", "thread-xyz"]);
  assert.ok(sel!.filters.some(([m, c, v]) => m === "eq" && c === "direction" && v === "inbound"), "inbound only");
  assert.ok(sel!.filters.some(([m, c, v]) => m === "is" && c === "processed_at" && v === null), "unprocessed only");
  assert.ok(ops.some((o) => o.table === "audit_log" && o.op === "insert"), "the gate-bypass is on the ledger");
});

test("X42.17(h): extractThreadNow claims each unprocessed message and names a processing failure per id", async () => {
  const { client, tables } = fakeDb({
    messages: [
      { id: "m-1", tenant_id: "t-1", thread_ref: "th", direction: "inbound", processed_at: null, raw_ref: "not-an-r2-ref", received_at: "2026-08-06T10:00:00Z", is_own_origin: false },
      { id: "m-2", tenant_id: "t-1", thread_ref: "th", direction: "inbound", processed_at: "2026-08-06T09:00:00Z", raw_ref: null, received_at: "2026-08-06T09:30:00Z", is_own_origin: false },
      { id: "m-3", tenant_id: "t-1", thread_ref: "other", direction: "inbound", processed_at: null, raw_ref: "not-an-r2-ref", received_at: "2026-08-06T10:01:00Z", is_own_origin: false },
    ],
  });
  const stats = await extractThreadNow(client as never, "t-1", "th");
  assert.equal(stats.scanned, 1, "only the thread's unprocessed inbound row is in scope (m-2 processed, m-3 another thread)");
  assert.equal(stats.claimed, 1);
  assert.ok(stats.errors.some((e) => e.startsWith("m-1: ") && e.includes("Malformed raw_ref")), "a processing failure is named per message id, never silent");
  assert.ok((tables.extraction_runs ?? []).some((r) => (r as { message_id?: string }).message_id === "m-1"), "the claim row exists — a retry sees it");
});

test("X42.33(o)×X42.20(a): the circle reads the ROW's laycan — a SPOT order's inferred window reaches ensureReachRadius", () => {
  // Live catch (Novo/Bizerte, 2026-08-10): the reach call passed only the
  // DESK-STATED laycan_to, so every SPOT order (laycan inferred, X42.33o)
  // registered with a laycan on the row and NO circle — "the circle needs
  // both" while both sat there. The lane then 400s at start. The reach call
  // must see stated OR inferred.
  const reg = routeSrc.slice(routeSrc.indexOf('case "register_order"'), routeSrc.indexOf('case "match_opens"'));
  assert.ok(reg.includes("laycan_to: q.laycan_to ?? inferredLaycan?.to ?? null"),
    "ensureReachRadius must receive the stated-or-inferred laycan, never the stated one alone");
});
