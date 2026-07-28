import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runAisDiscoverySweep, type SweepStats } from "@/lib/ais/sweep";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 120;

// X11.2 heartbeat projection: claimed = basins swept, processed = stubs
// inserted+updated; budget-skipped basins are logged, not failures.
const sweepMap = (s: SweepStats) => ({ claimed: s.basins_swept.length, processed: s.stubs_inserted + s.stubs_updated, errors: s.errors });

const run = (req: NextRequest) => runAisDiscoverySweep(undefined, { smallTonnageOnly: req.nextUrl.searchParams.get("small") === "1" });

/**
 * /api/workers/ais-sweep — the X14.1 discovery sweep: area queries over the
 * watched basins (credit-capped, rotating by day). Distinct from /api/workers/ais
 * (the per-IMO verifier) by design: different cadence, different budget,
 * different blast radius. Without DATALASTIC_API_KEY it fails closed loudly.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("ais-sweep", () => run(req), sweepMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** Vercel Cron calls GET with Authorization: Bearer $CRON_SECRET. */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "", cronSecret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const stats = await withHeartbeat("ais-sweep", () => run(req), sweepMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
