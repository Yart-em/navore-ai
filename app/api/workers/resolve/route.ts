import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runResolveBatch, type ResolveStats } from "@/lib/pipeline/resolve";
import { fireWorker } from "@/lib/ops/dispatch";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300; // was 60: the corpus outgrew it — resolve alone pages 4.5k aliases + 8.6k vessels before any work, and a 60 s death writes NOTHING (silent since 2026-08-06; facets froze at 424, 1,502 rows un-anonymized)

// X11.2 heartbeat projection: resolve has no claim queue (claimed/failed stay
// null, never 0); its work output is evidence_facets upserted.
const resolveMap = (s: ResolveStats) => ({ processed: s.facets_upserted, errors: s.errors });

/**
 * /api/workers/resolve — Zone 3 worker: entity resolution → common-root
 * dedup → noisy-OR corroboration → evidence_facets upsert.
 * POST: manual (x-ingest-secret). GET: Vercel Cron (Authorization bearer).
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "INGEST_WEBHOOK_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("resolve", () => runResolveBatch(), resolveMap);
    // X42.35(c): a run that RESOLVED rows fires the anonymizer itself — the
    // hourly cron stays as the safety net, the steady state is chained. A
    // zero-work run fires nothing.
    const anonymizeChain = stats.resolved_imo + stats.facets_upserted > 0
      ? await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, secret, "/api/workers/anonymize", {})
      : null;
    return NextResponse.json({ status: "ok", ...stats, ...(anonymizeChain ? { anonymize: anonymizeChain } : {}) });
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
    const stats = await withHeartbeat("resolve", () => runResolveBatch(), resolveMap);
    // X42.35(c): the cron run chains too — resolved rows fire the anonymizer now
    const ingestSecret = process.env.INGEST_WEBHOOK_SECRET;
    const anonymizeChain = stats.resolved_imo + stats.facets_upserted > 0 && ingestSecret
      ? await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, ingestSecret, "/api/workers/anonymize", {})
      : null;
    return NextResponse.json({ status: "ok", ...stats, ...(anonymizeChain ? { anonymize: anonymizeChain } : {}) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
