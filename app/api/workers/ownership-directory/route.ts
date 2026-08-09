import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { runDirectorySlice, directoryFresh, DIRECTORY_KEY } from "@/lib/discovery/fleet-directory";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/ownership-directory — X45.2: pull the vendor's full ownership
 * dump into the local directory (no server-side company filter exists —
 * probe-verified 2026-08-10). Self-chains until the pull completes (X38);
 * refuses a re-pull while fresh (30-day ownership TTL) unless force:true.
 * No cron (X42.35): fired on demand and by the fleet-sync path when stale.
 * Body: { pages?: number, force?: boolean, chain_depth?: number }.
 */
const MAX_CHAIN_DEPTH = 10; // 200 pages / 60-page slices ≈ 4 hops — 10 is a wall, not a plan

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { pages?: number; force?: boolean; chain_depth?: number };
  const depth = body.chain_depth ?? 0;
  try {
    const db = supabaseAdmin();
    if (!body.force && depth === 0) {
      const f = await directoryFresh(db);
      if (f.fresh) {
        return NextResponse.json({ status: "fresh", completed_at: f.completed_at, rows_total: f.rows_total });
      }
    }
    const stats = await runDirectorySlice(db, { pages: body.pages ?? 60 });
    await appendAuditLog(db, "worker:ownership-directory", { stats, depth });

    if (!stats.done && depth < MAX_CHAIN_DEPTH) {
      // the connect-cascade dispatch pattern: fire the next slice, confirm by
      // timeout — the platform delivers even when we never see the response
      const origin = process.env.APP_ORIGIN ?? "https://navore-ai.vercel.app";
      try {
        await fetch(`${origin}/api/workers/ownership-directory`, {
          method: "POST",
          headers: { "x-ingest-secret": secret, "content-type": "application/json" },
          body: JSON.stringify({ pages: body.pages ?? 60, chain_depth: depth + 1 }),
          signal: AbortSignal.timeout(5_000),
        });
      } catch { /* dispatch-confirmed-by-timeout — the chain link is away */ }
    }
    return NextResponse.json({ status: "ok", key: DIRECTORY_KEY, ...stats, chained: !stats.done && depth < MAX_CHAIN_DEPTH });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
