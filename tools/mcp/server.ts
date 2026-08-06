/**
 * X42.17 — the Navore MCP stdio server: the product's second client.
 *
 * A THIN client of POST /api/mcp (app/api/mcp/route.ts) — every tool is one
 * typed action over HTTP, audited there worker_runs-style. No raw SQL, no
 * curl: a fresh Claude session with only this MCP reproduces the desk's
 * flows through the same typed surface everything else uses.
 *
 * Register in a client (e.g. Claude Code):
 *   claude mcp add navore -- npm --prefix /path/to/navore-ai run mcp
 * or run directly:  npm run mcp
 *
 * Env (from .env.local or the shell):
 *   INGEST_WEBHOOK_SECRET  — required; the /api/mcp gate
 *   NAVORE_BASE_URL        — optional; default https://navore-ai.vercel.app
 */

import { readFileSync } from "node:fs";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MCP_TOOLS, tid } from "../../lib/mcp/tools";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// .env.local, loaded by hand (tools don't get Next's env) — tolerant of
// `KEY = value` spacing and whole-value quoting
try {
  for (const line of readFileSync(new URL("../../.env.local", import.meta.url), "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && !process.env[m[1]]) {
      const v = m[2].trim();
      process.env[m[1]] = v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v;
    }
  }
} catch { /* keys may come from the shell env */ }

const BASE = (process.env.NAVORE_BASE_URL ?? process.env.APP_ORIGIN ?? "https://navore-ai.vercel.app").replace(/\/$/, "");
const SECRET = process.env.INGEST_WEBHOOK_SECRET;
if (!SECRET) {
  console.error("INGEST_WEBHOOK_SECRET required (in .env.local or the shell) — it gates /api/mcp");
  process.exit(1);
}

async function callApi(action: string, tenantId: string | undefined, params: Record<string, unknown>): Promise<{ body: unknown; isError: boolean }> {
  try {
    const res = await fetch(`${BASE}/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-secret": SECRET! },
      body: JSON.stringify({ action, tenant_id: tenantId, params }),
      signal: AbortSignal.timeout(180_000), // render_calc / resolve_thread can be slow
    });
    const body = (await res.json().catch(() => ({ error: `http ${res.status} — non-JSON response` }))) as unknown;
    const isError = !res.ok || (typeof body === "object" && body !== null && "error" in body);
    return { body, isError };
  } catch (e) {
    return { body: { error: `fetch failed: ${(e as Error).message}`, base: BASE }, isError: true };
  }
}

const server = new McpServer({ name: "navore", version: "0.1.0" });

for (const [action, spec] of Object.entries(MCP_TOOLS)) {
  const shape: Record<string, z.ZodTypeAny> = { ...spec.params };
  // tenant_id rides at top level for tenant-scoped actions (and is accepted,
  // optionally, by the escape hatch) — never buried inside params
  if (spec.tenant) shape.tenant_id = tid;
  server.registerTool(
    action,
    { description: spec.description, inputSchema: shape },
    async (args) => {
      const { tenant_id, ...params } = args as Record<string, unknown> & { tenant_id?: string };
      // strip undefined so the route's zod sees only what the caller set
      const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined));
      const { body, isError } = await callApi(action, tenant_id, clean);
      return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }], isError };
    },
  );
}

// no top-level await — tsx emits CJS for tools/ (smoke-test catch)
server.connect(new StdioServerTransport()).catch((e) => {
  console.error("mcp connect failed:", e);
  process.exit(1);
});
