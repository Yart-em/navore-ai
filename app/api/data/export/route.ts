import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

export const runtime = "nodejs";
export const maxDuration = 60;

const TABLES = ["messages", "evidence", "estimates", "fixtures"] as const;
type Table = (typeof TABLES)[number];
const PAGE = 500;

/**
 * GET /api/data/export — archived-data export (SOW F13). The tenant pulls its
 * full ledger in an open format (JSONL, one row per line, paged). A trust
 * feature and a churn reducer, not a risk — every pull is audit-logged.
 *
 * Params: table (messages|evidence|estimates|fixtures), since (ISO cursor,
 * exclusive), tenant_id (until Supabase Auth lands on read APIs — the same
 * swap point as /api/data/open-tonnage).
 */
export async function GET(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (req.headers.get("x-ingest-secret") !== secret) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = req.nextUrl.searchParams;
  const table = url.get("table") as Table | null;
  const tenantId = url.get("tenant_id");
  const since = url.get("since");
  if (!table || !TABLES.includes(table)) {
    return NextResponse.json({ error: `table must be one of ${TABLES.join(", ")}` }, { status: 400 });
  }
  if (!tenantId) return NextResponse.json({ error: "tenant_id required" }, { status: 400 });

  const timeCol = table === "messages" ? "received_at" : table === "evidence" ? "extracted_at" : "created_at";
  const db = supabaseAdmin();
  let query = db.from(table).select("*").eq("tenant_id", tenantId).order(timeCol, { ascending: true }).limit(PAGE + 1);
  if (since) query = query.gt(timeCol, since);

  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const rows = data ?? [];
  const hasMore = rows.length > PAGE;
  const page = hasMore ? rows.slice(0, PAGE) : rows;
  const nextCursor = hasMore ? (page[page.length - 1] as Record<string, unknown>)[timeCol] : null;

  await appendAuditLog(db, "export:ledger", { tenant_id: tenantId, table, rows: page.length, since, next_cursor: nextCursor });

  const body = page.map((r) => JSON.stringify(r)).join("\n") + (page.length ? "\n" : "");
  return new NextResponse(body, {
    headers: {
      "content-type": "application/x-ndjson",
      "x-export-rows": String(page.length),
      ...(nextCursor ? { "x-next-cursor": String(nextCursor) } : {}),
    },
  });
}
