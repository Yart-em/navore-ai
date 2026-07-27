import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runSignalsFit } from "@/lib/pipeline/signals-fit";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { cargoTonnageFeeds, cellTrendFeeds, insuranceTrendFeeds } from "@/lib/signals/feeds";
import { oilFeeds } from "@/lib/signals/market-feeds";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * /api/workers/signals-fit — monthly sensitivity fit (SOW F7: partial pooling
 * per cell from the firm's own ledger) + feed snapshots. The fit is the only
 * writer of signals_models; readers never fit on the fly.
 */
async function runAll() {
  const stats = await runSignalsFit();
  // feed snapshots (dated, sourced — a stance says "as of <date>")
  const { pressureFeeds, negoLeadFeeds } = await import("@/lib/signals/market-plane-feeds");
  const feeds = [
    ...(await cellTrendFeeds()),
    ...(await insuranceTrendFeeds()),
    ...(await cargoTonnageFeeds()),
    ...(await pressureFeeds()),   // X4.3: per-lane, market-wide counts
    ...(await negoLeadFeeds()),   // X4.2: the forward signal the 3h embargo buys
  ];
  const { feeds: oil, errors: oilErrors } = await oilFeeds();
  for (const o of oil) {
    feeds.push({
      feed: o.symbol === "BZ=F" ? "oil_brent" : "oil_wti",
      scope: "global",
      payload: { name: o.name, last: o.last, week_ago: o.week_ago, delta_pct: o.delta_pct },
      as_of: o.as_of,
    });
  }
  const db = supabaseAdmin();
  let written = 0;
  for (const f of feeds) {
    const { error } = await db.from("signals_feeds").upsert(
      { feed: f.feed, scope: f.scope, payload: f.payload, as_of: f.as_of },
      { onConflict: "feed,scope,as_of" },
    );
    if (!error) written++;
  }
  await appendAuditLog(db, "worker:signals-feeds", { feeds: feeds.length, written, oil_errors: oilErrors });
  return { stats, feeds: feeds.length, feeds_written: written, oil_errors: oilErrors };
}

// X11.2 heartbeat projection: no claim queue — a full recompute plus feed
// snapshots (claimed/failed stay null); processed = cells fitted, the fit's
// named output (feed writes stay visible in the persisted stats blob).
const signalsFitMap = (r: Awaited<ReturnType<typeof runAll>>) => ({
  processed: r.stats.cells_fitted,
  errors: [...r.stats.errors, ...r.oil_errors],
});

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const result = await withHeartbeat("signals-fit", () => runAll(), signalsFitMap);
    return NextResponse.json({ status: "ok", ...result });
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
    const result = await withHeartbeat("signals-fit", () => runAll(), signalsFitMap);
    return NextResponse.json({ status: "ok", ...result });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
