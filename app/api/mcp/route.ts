import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { runMcpAction, type Ctx } from "@/lib/mcp/dispatch";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * POST /api/mcp — X42.17: the Navore MCP's typed backend, JSON transport.
 * The dispatch itself lives in lib/mcp/dispatch.ts, shared with the remote
 * MCP endpoint (app/api/mcp/http) — one dispatch, two transports. The MCP
 * stdio server (tools/mcp/server.ts) is a thin client of this route — no
 * raw SQL, no curl. X42.8-compliant: where a read had no endpoint, the
 * dispatch IS the minimal typed read endpoint; nothing here opens a new lane.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;

  const Body = z.object({ action: z.string().min(1), tenant_id: z.string().uuid().optional(), params: z.record(z.string(), z.unknown()).optional() });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 6) }, { status: 400 });
  const { action, tenant_id: tenantId } = parsed.data;
  const params = parsed.data.params ?? {};

  const db = supabaseAdmin();
  const ctx: Ctx = { db, origin, secret };
  await appendAuditLog(db, `mcp.${action}`, { tenant_id: tenantId ?? null, params_keys: Object.keys(params) }).catch(() => {});

  try {
    const out = await runMcpAction(ctx, action, tenantId ?? null, params);
    return NextResponse.json(out.body, { status: out.status });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message, action }, { status: 500 });
  }
}
