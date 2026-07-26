import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

export const runtime = "nodejs";
export const maxDuration = 60;

const TABLES = ["messages", "evidence", "estimates", "fixtures"] as const;
type Table = (typeof TABLES)[number];
const PAGE = 500;

/**
 * GET /api/data/export — archived-data export (SOW F13). The tenant pulls its
 * OWN ledger in an open format (JSONL, one row per line, paged). A trust
 * feature and a churn reducer, not a risk — every pull is audit-logged.
 *
 * Auth: Supabase Auth JWT → RLS-scoped client (SOW §6). There is deliberately
 * NO tenant_id parameter — the tenant comes from the verified token, and RLS
 * scopes every row. The previous `?tenant_id=` + shared-secret version let
 * any secret holder export ANY tenant's ledger (flagged in the HANDOFF
 * bounty round).
 *
 * Params: table (messages|evidence|estimates|fixtures), since (ISO cursor,
 * exclusive).
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const url = req.nextUrl.searchParams;
  const table = url.get("table") as Table | null;
  const since = url.get("since");
  if (!table || !TABLES.includes(table)) {
    return NextResponse.json({ error: `table must be one of ${TABLES.join(", ")}` }, { status: 400 });
  }

  const timeCol = table === "messages" ? "received_at" : table === "evidence" ? "extracted_at" : "created_at";
  let query = auth.db.from(table).select("*").order(timeCol, { ascending: true }).limit(PAGE + 1);
  if (since) query = query.gt(timeCol, since);

  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const rows = data ?? [];
  const hasMore = rows.length > PAGE;
  const page = hasMore ? rows.slice(0, PAGE) : rows;
  const nextCursor = hasMore ? (page[page.length - 1] as Record<string, unknown>)[timeCol] : null;

  // Audit writes are a system function (service role); the data itself was
  // read through RLS above, so this log can never outrun what the caller saw.
  await appendAuditLog(supabaseAdmin(), "export:ledger", { tenant_id: auth.tenantId, table, rows: page.length, since, next_cursor: nextCursor });

  const body = page.map((r) => JSON.stringify(r)).join("\n") + (page.length ? "\n" : "");
  return new NextResponse(body, {
    headers: {
      "content-type": "application/x-ndjson",
      "x-export-rows": String(page.length),
      ...(nextCursor ? { "x-next-cursor": String(nextCursor) } : {}),
    },
  });
}
