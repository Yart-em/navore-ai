import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { runConnectCascade, CASCADE_MAX_DEPTH, type CascadeStats } from "@/lib/backfill/connect-cascade";

export const runtime = "nodejs";
export const maxDuration = 300;

const Body = z.object({
  account_id: z.string().min(1),
  stage: z.enum(["backfill", "mine", "extract", "graph", "resolve"]).optional(),
  run_id: z.string().uuid().optional(),
  depth: z.number().int().min(0).max(CASCADE_MAX_DEPTH + 5).optional(),
  force: z.boolean().optional(),
});

/**
 * POST /api/workers/connect-cascade — X27.6: the connect hook. One bounded
 * slice (backfill → mine → resolve) per invocation; each slice fires the
 * next over this same route until the cascade completes. Triggered by
 * /api/accounts/callback on creation_success/sync_success; callable by hand
 * with `{account_id, force:true}` for an ops re-run.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }

  // Chain links ride APP_ORIGIN (trusted). req.nextUrl.origin is the fallback
  // ONLY for local dev — in production APP_ORIGIN is set (the connect route
  // already hard-requires it), and on a secret-gated route the origin only
  // ever comes from a previous link that itself started at APP_ORIGIN.
  const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;

  try {
    let result: CascadeStats | null = null;
    return await withHeartbeat("connect-cascade", async () => {
      const stats = await runConnectCascade(supabaseAdmin(), {
        accountId: parsed.data.account_id,
        stage: parsed.data.stage,
        runId: parsed.data.run_id,
        depth: parsed.data.depth,
        force: parsed.data.force,
        origin,
        secret,
      });
      result = stats;
      return NextResponse.json(stats, { status: stats.interrupted ? 502 : 200 });
    }, () => ({
      claimed: result?.backfill?.events_seen ?? result?.mine?.messages_scanned ?? result?.resolve?.candidates ?? null,
      processed: result?.backfill?.ingested ?? result?.mine?.survivors ?? result?.resolve?.resolved ?? null,
      errors: result?.interrupted ? [result.interrupted] : [],
    }));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
