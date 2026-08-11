import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runGraphUpdateAll, type GraphStats } from "@/lib/mining/graph";
import { runAccessPublishAll, type AccessPublishStats } from "@/lib/access/publish";
import { fireWorker } from "@/lib/ops/dispatch";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
// 300 with a 180 s graph phase: the writer loops pages until drained or the
// budget ends (per-page watermark — a hard kill resumes exactly), and the
// access publish always gets the remainder, so a graph backlog can never
// starve it (X30.3-followup: 10/10 consecutive timeouts on the 120 s ceiling).
export const maxDuration = 300;

/** The graph phase budget; access publish gets what remains. */
const GRAPH_PHASE_MS = 180_000;

// X11.2 heartbeat projection: claimed = evidence scanned, processed = links
// written/refreshed. This worker is deterministic — model_calls is always 0.
const graphMap = (runs: GraphStats[]) => ({
  claimed: runs.reduce((s, r) => s + r.evidence_scanned, 0),
  processed: runs.reduce((s, r) => s + r.links_written + r.links_refreshed, 0),
  errors: runs.flatMap((r) => r.errors.map((e) => `${r.tenant_id}: ${e}`)),
});

function summarize(runs: GraphStats[], access: AccessPublishStats[] = []) {
  return {
    tenants: runs.length,
    evidence_scanned: runs.reduce((s, r) => s + r.evidence_scanned, 0),
    links_written: runs.reduce((s, r) => s + r.links_written, 0),
    links_refreshed: runs.reduce((s, r) => s + r.links_refreshed, 0),
    direct_owner: runs.reduce((s, r) => s + r.direct_owner, 0),
    via_broker: runs.reduce((s, r) => s + r.via_broker, 0),
    registry_only: runs.reduce((s, r) => s + r.registry_only, 0),
    unattributed: runs.reduce((s, r) => s + r.unattributed, 0),
    logical_sources_written: runs.reduce((s, r) => s + r.logical_sources_written, 0),
    // X32 — the shared-plane publish, same cycle
    access_published: access.reduce((s, r) => s + r.published, 0),
    access_refreshed: access.reduce((s, r) => s + r.refreshed, 0),
    access_skipped_registry_only: access.reduce((s, r) => s + r.skipped_registry_only, 0),
    errors: [...runs.flatMap((r) => r.errors), ...access.flatMap((r) => r.errors)].slice(0, 30),
  };
}

async function runAll(tenants: number) {
  const runs = await runGraphUpdateAll(tenants, undefined, { deadlineMs: GRAPH_PHASE_MS });
  const access = await runAccessPublishAll(tenants);
  return { runs, access };
}

/**
 * /api/workers/graph-update — the X30.3 continuous graph writer: new
 * evidence updates the vessel⇄contact graph (position, dates, cargo, rate)
 * one processing cycle behind extraction, plus X31.2 logical_sources.
 * Deterministic — no model calls, ever.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { tenants?: number };
  try {
    const { runs, access } = await withHeartbeat("graph-update", () => runAll(body.tenants ?? 10), (r) => graphMap(r.runs));
    const summary = summarize(runs, access);
    // X42.35(c): a run that WROTE links fires the resolver itself — the */15
    // cron stays as the safety net, the steady state is chained. A zero-write
    // run fires nothing.
    const resolveChain = summary.links_written + summary.links_refreshed > 0
      ? await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, secret, "/api/workers/resolve", {})
      : null;
    return NextResponse.json({ status: "ok", ...summary, ...(resolveChain ? { resolve: resolveChain } : {}) });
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
    const { runs, access } = await withHeartbeat("graph-update", () => runAll(10), (r) => graphMap(r.runs));
    const summary = summarize(runs, access);
    // X42.35(c): the cron run chains too — written links fire the resolver now
    const ingestSecret = process.env.INGEST_WEBHOOK_SECRET;
    const resolveChain = summary.links_written + summary.links_refreshed > 0 && ingestSecret
      ? await fireWorker(process.env.APP_ORIGIN ?? req.nextUrl.origin, ingestSecret, "/api/workers/resolve", {})
      : null;
    return NextResponse.json({ status: "ok", ...summary, ...(resolveChain ? { resolve: resolveChain } : {}) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
