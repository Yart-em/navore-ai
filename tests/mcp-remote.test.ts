/**
 * The remote Navore MCP endpoint (app/api/mcp/http/route.ts) — the Streamable
 * HTTP transport sharing lib/mcp/dispatch.ts + lib/mcp/tools.ts with the JSON
 * route and the stdio server. No DB here: the no-database methods answer in
 * full, and the tools/call path is proven up to the env gate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { MCP_TOOLS } from "../lib/mcp/tools";
import { POST, GET } from "../app/api/mcp/http/route";

const SECRET = "test-mcp-secret-0123456789abcdef";
// the route reads env per request — setting it before the first call suffices
process.env.INGEST_WEBHOOK_SECRET = SECRET;

function rpc(body: unknown, key?: string | null) {
  const url = key === undefined
    ? "https://navore.test/api/mcp/http"
    : `https://navore.test/api/mcp/http?key=${key}`;
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("auth: no key and a wrong key are both 401; the right key opens", async () => {
  assert.equal((await POST(rpc({ jsonrpc: "2.0", id: 1, method: "ping" }))).status, 401);
  assert.equal((await POST(rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, "wrong"))).status, 401);
  const ok = await POST(rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, SECRET));
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).result, {});
});

test("initialize: echoes the client's protocol version, advertises tools, carries the desk instructions", async () => {
  const res = await POST(rpc({ jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }, SECRET));
  const body = await res.json();
  assert.equal(body.id, 7);
  assert.equal(body.result.protocolVersion, "2025-06-18", "the client gets its own version back");
  assert.equal(body.result.serverInfo.name, "navore");
  assert.ok(body.result.capabilities.tools, "tools capability advertised");
  assert.match(body.result.instructions, /tenant_id/, "the desk's one gotcha is in the instructions");
});

test("notifications get 202 with no body (never a response frame)", async () => {
  const res = await POST(rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, SECRET));
  assert.equal(res.status, 202);
  assert.equal(await res.text(), "");
});

test("tools/list: the full 35-action surface with valid object schemas — the SAME registry as stdio", async () => {
  const res = await POST(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, SECRET));
  const { tools } = (await res.json()).result;
  // 35: +3 on 2026-08-15 — X51.5(b) resolve_loop / loop_status / loop_wake,
  // the reasoning loop's dispatch, watch and wake doors.
  assert.equal(tools.length, 35);
  assert.deepEqual(tools.map((t: { name: string }) => t.name).sort(), Object.keys(MCP_TOOLS).sort(), "one registry, both transports");
  for (const t of tools) {
    assert.equal(t.inputSchema.type, "object", t.name);
    assert.ok(t.description.length > 20, t.name);
    assert.ok(!("$schema" in t.inputSchema), "bare JSON Schema for the client");
    if (MCP_TOOLS[t.name as keyof typeof MCP_TOOLS].tenant) {
      assert.ok(t.inputSchema.required?.includes("tenant_id"), `${t.name} requires tenant_id`);
      assert.equal(t.inputSchema.properties.tenant_id.type, "string");
    }
  }
  // spot-check a description survives with its zod .describe text
  const qm = tools.find((t: { name: string }) => t.name === "queue_message");
  assert.match(qm.inputSchema.properties.force_reason.description, /re-introduction/);
});

test("tools/call: unknown tool and a missing tenant_id are JSON-RPC invalid-params, not crashes", async () => {
  const unknown = await POST(rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "drop_table", arguments: {} } }, SECRET));
  const u = await unknown.json();
  assert.equal(u.error.code, -32602);
  assert.match(u.error.message, /unknown tool/);

  const noTenant = await POST(rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "orders", arguments: {} } }, SECRET));
  const nt = await noTenant.json();
  assert.equal(nt.error.code, -32602);
  assert.match(nt.error.message, /tenant_id/);
});

test("tools/call: the dispatch executes end-to-end up to the environment gate (no Supabase in tests)", async () => {
  const prev = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    const res = await POST(rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "worker_health", arguments: {} } }, SECRET));
    const body = await res.json();
    assert.equal(body.result.isError, true, "the missing env surfaces AS the tool result, never a crashed frame");
    assert.match(body.result.content[0].text, /Supabase is not configured/);
  } finally {
    if (prev.url) process.env.SUPABASE_URL = prev.url;
    if (prev.key) process.env.SUPABASE_SERVICE_ROLE_KEY = prev.key;
  }
});

test("GET is a documented 405 (stateless, no SSE)", async () => {
  const res = await GET(new NextRequest(`https://navore.test/api/mcp/http?key=${SECRET}`));
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("Allow"), "POST");
  assert.match((await res.json()).error, /stateless/);
});

test("one dispatch, one registry — the transports cannot drift", () => {
  const jsonRoute = readFileSync(new URL("../app/api/mcp/route.ts", import.meta.url), "utf8");
  const httpRoute = readFileSync(new URL("../app/api/mcp/http/route.ts", import.meta.url), "utf8");
  const stdio = readFileSync(new URL("../tools/mcp/server.ts", import.meta.url), "utf8");
  for (const src of [jsonRoute, httpRoute]) {
    assert.ok(src.includes('from "@/lib/mcp/dispatch"'), "both HTTP transports share lib/mcp/dispatch");
    assert.ok(!src.includes("async function dispatch"), "no dispatch copy left in a route");
  }
  assert.ok(httpRoute.includes('from "@/lib/mcp/tools"') && stdio.includes('lib/mcp/tools'), "both MCP transports share lib/mcp/tools");
  assert.ok(stdio.includes("Object.entries(MCP_TOOLS)"), "the stdio server registers from the shared registry");
});
