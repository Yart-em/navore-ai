import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { runReleaseWorker, type ReleaseStats } from "@/lib/market/release";
import { runCrossTenantMerge, type CrossTenantStats } from "@/lib/market/cross-tenant";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300; // was 60: the corpus outgrew it — resolve alone pages 4.5k aliases + 8.6k vessels before any work, and a 60 s death writes NOTHING (silent since 2026-08-06; facets froze at 424, 1,502 rows un-anonymized)

// X11.2 heartbeat projection: claimed = candidate rows scanned across
// evidence/fixtures/rounds, processed = rows released into the market plane.
const releaseMap = (s: ReleaseStats) => ({ claimed: s.evidence_scanned + s.fixtures_scanned + s.rounds_scanned, processed: s.released, errors: s.errors });
const crossTenantMap = (s: CrossTenantStats) => ({ claimed: s.scanned, processed: s.rows_absorbed, errors: s.errors });

/**
 * X1.3 — after a batch that RELEASED rows, fire the cross-tenant pass as its
 * own invocation (the release run keeps its 300 s for the embargo ladder; the
 * merge is a separate stage, not a tail on an already-long run). Cascade
 * doctrine: the awaited 5 s timeout IS the dispatch confirmation — the pass
 * runs untethered; a real failure is returned, named.
 */
async function fireCrossTenant(origin: string, secret: string): Promise<{ dispatched: boolean; detail: string }> {
  try {
    const res = await fetch(`${origin}/api/workers/release`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-secret": secret },
      body: JSON.stringify({ cross_tenant: true }),
      signal: AbortSignal.timeout(5_000),
    });
    return { dispatched: true, detail: `http ${res.status}` };
  } catch (e) {
    const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
    return timeout
      ? { dispatched: true, detail: "dispatch confirmed by timeout — the cross-tenant pass runs untethered" }
      : { dispatched: false, detail: (e as Error).message.slice(0, 200) };
  }
}

/**
 * POST /api/workers/release (manual, secret-gated) · GET (Vercel Cron).
 * The embargo ladder, executed: private-plane rows past their embargo move
 * into the market plane — contributor identity stripped, event-time clock,
 * 15-minute release buckets (Market-Execution-SOW X1.1).
 *
 * POST {cross_tenant: true} runs the X1.3 stage instead: the GLOBAL merge
 * pass over market_fixtures (one fixture heard by N desks → ONE row,
 * corroboration_n=N; conflicting rates both kept, flagged disputed). Fired
 * by this route itself after any batch that released rows.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { cross_tenant?: boolean };
  try {
    if (body.cross_tenant === true) {
      const stats = await withHeartbeat("release", () => runCrossTenantMerge(supabaseAdmin()), crossTenantMap);
      return NextResponse.json({ status: "ok", stage: "cross_tenant", ...stats });
    }
    const stats = await withHeartbeat("release", () => runReleaseWorker(), releaseMap);
    // X1.3: a batch that released rows triggers the merge pass; a zero-release
    // run fires nothing (the cron stays the safety net).
    const crossTenant = stats.released > 0
      ? await fireCrossTenant(process.env.APP_ORIGIN ?? req.nextUrl.origin, secret)
      : null;
    return NextResponse.json({ status: "ok", ...stats, ...(crossTenant ? { cross_tenant: crossTenant } : {}) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (req.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("release", () => runReleaseWorker(), releaseMap);
    // X1.3: same chain off the cron run — the secret is server-side env here
    const ingestSecret = process.env.INGEST_WEBHOOK_SECRET;
    const crossTenant = stats.released > 0 && ingestSecret
      ? await fireCrossTenant(process.env.APP_ORIGIN ?? req.nextUrl.origin, ingestSecret)
      : null;
    return NextResponse.json({ status: "ok", ...stats, ...(crossTenant ? { cross_tenant: crossTenant } : {}) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
