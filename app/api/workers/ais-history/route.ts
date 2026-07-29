import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { recordAuthRejection } from "@/lib/ops/auth-events";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { runHistoryBackfill, HISTORY_WINDOW_TIERS, type HistoryBackfillStats, type HistoryWindowTier } from "@/lib/ais/history";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 120;

// X11.2: claimed = calls reconstructed, processed = inserted (overlaps skipped
// are logged in stats, not failures) — the detector keys on the heartbeat row
// even though the lane is cronless/on-demand.
const hbMap = (s: HistoryBackfillStats) => ({ claimed: s.calls_reconstructed, processed: s.calls_inserted, errors: s.errors });

/**
 * /api/workers/ais-history — X16.3 per-vessel history backfill. POST
 * {imo, tier} with the ingest secret. NEVER fleet-wide by design: the window
 * tiers are wave1 (45 d) / repeat_trader (90 d) / near_fixture_dd (365 d) at
 * 1 credit per vessel-day — the credits_spent figure is in the response.
 * No cron: the sweep's own port_calls accrue the same data free going forward;
 * this exists for a named candidate when the willingness question is live.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    await recordAuthRejection(supabaseAdmin(), "/api/workers/ais-history", "bad x-ingest-secret");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let body: { imo?: unknown; tier?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "JSON body required: {imo, tier}" }, { status: 400 });
  }
  const imo = Number(body.imo);
  if (!Number.isInteger(imo) || imo <= 0) {
    return NextResponse.json({ error: "imo must be a positive integer" }, { status: 400 });
  }
  const tier = body.tier as HistoryWindowTier;
  if (!tier || !(tier in HISTORY_WINDOW_TIERS)) {
    return NextResponse.json({ error: `tier must be one of: ${Object.keys(HISTORY_WINDOW_TIERS).join(", ")} (window-tier doctrine, SOW X16.3 — never fleet-wide)` }, { status: 400 });
  }
  try {
    const stats = await withHeartbeat("ais-history", () => runHistoryBackfill(supabaseAdmin(), imo, tier), hbMap);
    return NextResponse.json({ status: "ok", ...stats });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
