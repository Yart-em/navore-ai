import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runMining, runMiningAllTenants, type MineStats } from "@/lib/mining/mine";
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

function summarize(runs: MineStats[]) {  return {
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
    }, {}),    survivors: runs.reduce((s, r) => s + r.survivors, 0),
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
 * X42.25(c) — cascade parity, standing: after a tenant's mine run SAW work,
 * fire that tenant's extract immediately (the hand-fired cascade's
 * mine → extract chain, minus the human). The 5 s dispatch doctrine: a
 * timeout means the extraction runs untethered; a failure is named on the
 * response, never silent.
 */
async function fireExtractForActiveTenants(
  req: NextRequest,
  runs: MineStats[],
): Promise<{ tenant_id: string; dispatched: boolean; detail: string }[]> {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return [];
  const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;
  const active = runs.filter((r) => r.messages_scanned > 0 || r.senders_seen > 0);
  const out: { tenant_id: string; dispatched: boolean; detail: string }[] = [];
  for (const r of active) {
    try {
      const res = await fetch(`${origin}/api/workers/extract`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ingest-secret": secret },
        body: JSON.stringify({ tenant_id: r.tenant_id, limit: 25 }),
        signal: AbortSignal.timeout(5_000),
      });
      out.push({ tenant_id: r.tenant_id, dispatched: true, detail: `http ${res.status}` });
    } catch (e) {
      const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
      out.push(timeout
        ? { tenant_id: r.tenant_id, dispatched: true, detail: "dispatch confirmed by timeout — extraction runs untethered" }
        : { tenant_id: r.tenant_id, dispatched: false, detail: (e as Error).message.slice(0, 120) });
    }
  }
  return out;
}

/**
 * /api/workers/mine-mailbox — the X34.1 historical-mining lane: the X28
 * cascade (email) and the X27 two-day rule (chat), per ACTIVE tenant, the
 * longest-waiting first (X42.25a). Stage counts with reasons land on the
 * heartbeat; the unread-media gap (X27.4) is a counter, never a silent skip.
 * X42.25(c): tenants with new work get their extract fired in the same run —
 * the pipeline no longer depends on a hand-fired cascade.
 *
 * X55.6: the hourly cron is DEAD — the lane is redundant with email-sync
 * since X42.29 as a scheduled sweep. The residual duties above are now
 * EVENT-FIRED: email-sync calls this route with { tenant_id } for each
 * tenant that landed new mail (the X42.35 fire-on-work pattern), and this
 * route stays the manual/on-demand door (UNSCHEDULED_WORKERS, the X55.2
 * vessel-find precedent). A scoped call mines that one tenant; an unscoped
 * call keeps the all-active-tenants rotation.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { tenants?: number; tenant_id?: string };
  try {
    const runs = await withHeartbeat("mine-mailbox", () =>
      body.tenant_id
        ? runMining(body.tenant_id).then((r) => [r]) // X55.6: the event-fired scope — one mailbox's drain, never the plane
        : runMiningAllTenants(body.tenants ?? 10), miningMap);
    const extractFired = await fireExtractForActiveTenants(req, runs);
    return NextResponse.json({ status: "ok", ...summarize(runs), extract_fired: extractFired });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

/** On-demand all-tenants drain (ex-Vercel-Cron shape; X55.6 removed the schedule — see UNSCHEDULED_WORKERS). */
export async function GET(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return NextResponse.json({ error: "CRON_SECRET not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "", cronSecret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const runs = await withHeartbeat("mine-mailbox", () => runMiningAllTenants(10), miningMap);
    const extractFired = await fireExtractForActiveTenants(req, runs);
    return NextResponse.json({ status: "ok", ...summarize(runs), extract_fired: extractFired });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
