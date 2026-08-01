import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runReplyResolveAll, type ReplyResolveStats } from "@/lib/contacts/reply-resolve";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300;

// X11.2 heartbeat projection: claimed = replies scanned, processed = verdicts
// that changed state (chips, tombstones, referrals, suppressions, opens).
const replyMap = (runs: ReplyResolveStats[]) => ({
  claimed: runs.reduce((s, r) => s + r.replies_scanned, 0),
  processed: runs.reduce((s, r) => s + r.chipped + r.tombstoned + r.referrals + r.channels_suppressed + r.conversation_open + r.decayed_unresponsive, 0),
  errors: runs.flatMap((r) => r.errors.map((e) => `${r.tenant_id}: ${e}`)),
});

function summarize(runs: ReplyResolveStats[]) {
  return {
    tenants: runs.length,
    replies_scanned: runs.reduce((s, r) => s + r.replies_scanned, 0),
    verdicts: runs.reduce<Record<string, number>>((a, r) => {
      for (const [k, v] of Object.entries(r.verdicts)) a[k] = (a[k] ?? 0) + v;
      return a;
    }, {}),
    chipped: runs.reduce((s, r) => s + r.chipped, 0),
    tombstoned: runs.reduce((s, r) => s + r.tombstoned, 0),
    referrals: runs.reduce((s, r) => s + r.referrals, 0),
    channels_suppressed: runs.reduce((s, r) => s + r.channels_suppressed, 0),
    conversation_open: runs.reduce((s, r) => s + r.conversation_open, 0),
    decayed_unresponsive: runs.reduce((s, r) => s + r.decayed_unresponsive, 0),
    model_calls: runs.reduce((s, r) => s + r.model_calls, 0),
    latency: runs.map((r) => r.latency ?? null).filter(Boolean).at(-1) ?? null, // X38 R8: p50/p95 + observed concurrency, on the response
    errors: runs.flatMap((r) => r.errors.map((e) => `${r.tenant_id.slice(0, 8)}: ${e}`)).slice(0, 30),
  };
}

/**
 * /api/workers/reply-resolve — X37.2/X37.5: every inbound reply from a
 * counterparty we wrote to is judged on its CONTENT (engaged / declined /
 * wrong_contact / redirect / wrong_channel / counter_question / noise), the
 * graph actions follow X37.3, and the decay pass demotes pending →
 * unresponsive — never against a thread that ends on THEIR message.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { tenants?: number };
  try {
    const runs = await withHeartbeat("reply-resolve", () => runReplyResolveAll(body.tenants ?? 10), replyMap);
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
    const runs = await withHeartbeat("reply-resolve", () => runReplyResolveAll(10), replyMap);
    return NextResponse.json({ status: "ok", ...summarize(runs) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
