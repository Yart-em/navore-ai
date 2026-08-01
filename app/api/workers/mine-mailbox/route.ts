import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runMiningAllTenants, type MineStats } from "@/lib/mining/mine";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300;

// X11.2 heartbeat projection: claimed = messages scanned, processed =
// messages cascade-marked; stage kills and the unread-media gap ride the
// stats (X34.1: /ops reports counts dropped at each stage with reasons).
const miningMap = (runs: MineStats[]) => ({
  claimed: runs.reduce((s, r) => s + r.messages_scanned, 0),
  processed: runs.reduce((s, r) => s + r.messages_marked, 0),
  errors: runs.flatMap((r) => r.errors.map((e) => `${r.tenant_id}: ${e}`)),
});

function summarize(runs: MineStats[]) {
  return {
    tenants: runs.length,
    messages_scanned: runs.reduce((s, r) => s + r.messages_scanned, 0),
    senders_seen: runs.reduce((s, r) => s + r.senders_seen, 0),
    chats_seen: runs.reduce((s, r) => s + r.chats_seen, 0),
    stage_kills: runs.reduce(
      (a, r) => ({
        domain: a.domain + r.stage_kills.domain,
        subject: a.subject + r.stage_kills.subject,
        body: a.body + r.stage_kills.body,
        blacklist_confirmed: a.blacklist_confirmed + r.stage_kills.blacklist_confirmed,
      }),
      { domain: 0, subject: 0, body: 0, blacklist_confirmed: 0 },
    ),
    kill_reasons: runs.reduce<Record<string, number>>((a, r) => {
      for (const [k, v] of Object.entries(r.kill_reasons)) a[k] = (a[k] ?? 0) + v;
      return a;
    }, {}),
    survivors: runs.reduce((s, r) => s + r.survivors, 0),
    kept_doubtful: runs.reduce((s, r) => s + r.kept_doubtful, 0),
    unread_media: runs.reduce((s, r) => s + r.unread_media, 0), // X27.4 — the vendor gap, counted
    stage4_documents: runs.reduce((s, r) => s + r.stage4_documents, 0),
    vcards_written: runs.reduce((s, r) => s + r.vcards_written, 0),
    model_calls: runs.reduce((s, r) => s + r.model_calls, 0),
    latency: runs.map((r) => r.latency ?? null).filter(Boolean).at(-1) ?? null, // X38 R8: p50/p95 + observed concurrency, on the response
    errors: runs.flatMap((r) => r.errors.map((e) => `${r.tenant_id.slice(0, 8)}: ${e}`)).slice(0, 30),
  };
}

/**
 * /api/workers/mine-mailbox — the X34.1 historical-mining cron: the X28
 * cascade (email) and the X27 two-day rule (chat), per tenant from its
 * cursor. Stage counts with reasons land on the heartbeat; the unread-media
 * gap (X27.4) is a counter, never a silent skip.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { tenants?: number };
  try {
    const runs = await withHeartbeat("mine-mailbox", () => runMiningAllTenants(body.tenants ?? 10), miningMap);
    return NextResponse.json({ status: "ok", ...summarize(runs) });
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
    const runs = await withHeartbeat("mine-mailbox", () => runMiningAllTenants(10), miningMap);
    return NextResponse.json({ status: "ok", ...summarize(runs) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
