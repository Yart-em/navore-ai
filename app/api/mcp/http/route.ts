import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { runMcpAction, type Ctx } from "@/lib/mcp/dispatch";
import { MCP_TOOLS } from "@/lib/mcp/tools";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * GET/POST /api/mcp/http — the REMOTE Navore MCP (X42.17's second transport):
 * MCP Streamable HTTP, stateless, for Claude Desktop's "custom connector →
 * remote MCP server URL" UI and any other HTTP MCP client. The dispatch is
 * the SAME lib/mcp/dispatch.ts the JSON route and the stdio server use — one
 * tool surface, three transports.
 *
 * Auth: the same INGEST_WEBHOOK_SECRET as every worker lane, accepted as the
 * `x-ingest-secret` header OR a `?key=` query parameter (the Desktop
 * connector UI has no static-header field — the key rides the URL there;
 * it is a personal-desk shared secret, TLS-only, and every call is audited
 * with the transport named).
 */

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "navore", version: "0.2.0" };
const INSTRUCTIONS =
  "Navore desk tools — 30 typed actions over the live workspace. Most reads and all writes need " +
  "tenant_id (the desk's workspace UUID); if you do not have it, call query_readonly with " +
  "table \"tenants\" first (no tenant_id needed). Outbound tools never send — queue_message " +
  "queues a draft for HUMAN approval with the desk rules enforced (own-identities blocklist, " +
  "no-reintroduction check, 30-minute review buffer). query_readonly is a logged escape hatch — " +
  "prefer the typed tools.";

function unauthorized(): NextResponse {
  return NextResponse.json({ error: "unauthorized — pass x-ingest-secret or ?key=" }, { status: 401 });
}

/** The tool list, built once from the shared registry. */
function toolList() {
  return Object.entries(MCP_TOOLS).map(([name, spec]) => {
    const shape: Record<string, z.ZodTypeAny> = { ...spec.params };
    if (spec.tenant) shape.tenant_id = z.string().uuid().describe("tenant UUID (the desk's workspace)");
    const schema = z.toJSONSchema(z.object(shape)) as Record<string, unknown>;
    delete schema.$schema; // MCP clients want a bare JSON Schema object
    return { name, description: spec.description, inputSchema: schema };
  });
}

type JsonRpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}
function rpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

async function handleMessage(
  msg: JsonRpc,
  /** lazy — initialize/tools/list must answer without a database */
  getCtx: () => Ctx,
): Promise<{ respond: object | null; status: number }> {
  const id = msg.id ?? null;
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { respond: rpcError(id, -32600, "invalid JSON-RPC 2.0 request"), status: 200 };
  }
  // notifications never get a response — over HTTP, 202 Accepted with no body
  if (msg.method.startsWith("notifications/")) return { respond: null, status: 202 };

  switch (msg.method) {
    case "initialize": {
      const requested = (msg.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      return {
        respond: rpcResult(id, {
          protocolVersion: typeof requested === "string" && requested ? requested : PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        }),
        status: 200,
      };
    }
    case "ping":
      return { respond: rpcResult(id, {}), status: 200 };
    case "tools/list":
      return { respond: rpcResult(id, { tools: toolList() }), status: 200 };
    case "tools/call": {
      const name = typeof msg.params?.name === "string" ? msg.params.name : null;
      if (!name || !(name in MCP_TOOLS)) {
        return { respond: rpcError(id, -32602, `unknown tool "${name ?? ""}" — tools/list has the surface`), status: 200 };
      }
      const spec = MCP_TOOLS[name];
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const tenantId = typeof args.tenant_id === "string" ? args.tenant_id : null;
      if (spec.tenant && !tenantId) {
        return { respond: rpcError(id, -32602, `${name} needs tenant_id (the desk's workspace UUID — query_readonly on "tenants" finds it)`), status: 200 };
      }
      const params = Object.fromEntries(Object.entries(args).filter(([k, v]) => k !== "tenant_id" && v !== undefined));
      try {
        const ctx = getCtx();
        await appendAuditLog(ctx.db, `mcp.${name}`, { tenant_id: tenantId, params_keys: Object.keys(params), transport: "http-remote" }).catch(() => {});
        const out = await runMcpAction(ctx, name, tenantId, params);
        const isError = out.status >= 400 || (typeof out.body === "object" && out.body !== null && "error" in out.body);
        return {
          respond: rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out.body, null, 2) }], isError }),
          status: 200,
        };
      } catch (e) {
        return {
          respond: rpcResult(id, { content: [{ type: "text", text: JSON.stringify({ error: (e as Error).message, action: name }) }], isError: true }),
          status: 200,
        };
      }
    }
    default:
      return { respond: rpcError(id, -32601, `method not found: ${msg.method}`), status: 200 };
  }
}

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  const presented = req.headers.get("x-ingest-secret") ?? req.nextUrl.searchParams.get("key") ?? "";
  if (secretEquals(presented, secret) === false) return unauthorized();

  const getCtx = (): Ctx => ({
    db: supabaseAdmin(),
    origin: process.env.APP_ORIGIN ?? req.nextUrl.origin,
    secret,
  });

  const raw = await req.json().catch(() => null);
  if (raw == null) {
    return NextResponse.json(rpcError(null, -32700, "parse error — body must be JSON-RPC 2.0"), { status: 200 });
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return NextResponse.json(rpcError(null, -32600, "empty batch"), { status: 200 });
    const out = await Promise.all(raw.map((m) => handleMessage(m as JsonRpc, getCtx)));
    const responses = out.filter((o) => o.respond != null).map((o) => o.respond);
    if (responses.length === 0) return new NextResponse(null, { status: 202 });
    return NextResponse.json(responses);
  }
  const single = await handleMessage(raw as JsonRpc, getCtx);
  if (single.respond == null) return new NextResponse(null, { status: single.status });
  return NextResponse.json(single.respond);
}

/** Stateless: no SSE stream. The Streamable HTTP spec permits a server to
 *  refuse GET when it never initiates server-to-client messages. */
export async function GET(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  const presented = req.headers.get("x-ingest-secret") ?? req.nextUrl.searchParams.get("key") ?? "";
  if (!secret || secretEquals(presented, secret) === false) return unauthorized();
  return NextResponse.json({
    error: "this MCP endpoint is stateless POST-only (no SSE stream)",
    methods: ["initialize", "ping", "tools/list", "tools/call", "notifications/*"],
    server: SERVER_INFO,
  }, { status: 405, headers: { Allow: "POST" } });
}
