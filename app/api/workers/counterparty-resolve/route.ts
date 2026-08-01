import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runCounterpartyResolveAll, type ResolveStats, RESOLVE_POOL } from "@/lib/mining/resolve";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300;

// X11.2 heartbeat projection: claimed = companies scanned, processed =
// verdicts written; the X38 pool size is NAMED and rides the stats (R2/R8).
const resolveMap = (runs: ResolveStats[]) => ({
  claimed: runs.reduce((s, r) => s + r.candidates, 0),
  processed: runs.reduce((s, r) => s + r.resolved, 0),
  errors: runs.flatMap((r) => r.errors.map((e) => `${r.tenant_id}: ${e}`)),
});

function summarize(runs: ResolveStats[]) {
  return {
    tenants: runs.length,
    pool: RESOLVE_POOL, // X38 R2: the pool size is a named constant, surfaced
    candidates: runs.reduce((s, r) => s + r.candidates, 0),
    resolved: runs.reduce((s, r) => s + r.resolved, 0),
    suppliers: runs.reduce((s, r) => s + r.suppliers, 0),
    roles: runs.reduce<Record<string, number>>((a, r) => {
      for (const [k, v] of Object.entries(r.roles)) a[k] = (a[k] ?? 0) + v;
      return a;
    }, {}),
    no_history: runs.reduce((s, r) => s + r.no_history, 0),
    latency: runs.map((r) => r.latency ?? null).filter(Boolean).at(-1) ?? null,
    model_calls: runs.reduce((s, r) => s + r.model_calls, 0),
    errors: runs.flatMap((r) => r.errors.map((e) => `${r.tenant_id.slice(0, 8)}: ${e}`)).slice(0, 30),
  };
}

/**
 * /api/workers/counterparty-resolve — X29: every surviving counterparty gets
 * a role and can_supply_tonnage from its OWN messages (intent over vocabulary,
 * evidence quotable). X38: the lane fans out RESOLVE_POOL-wide per invocation.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = (await req.json().catch(() => ({}))) as { limit?: number };
  try {
    const runs = await withHeartbeat("counterparty-resolve", () => runCounterpartyResolveAll(body.limit ?? 25), resolveMap);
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
    const runs = await withHeartbeat("counterparty-resolve", () => runCounterpartyResolveAll(25), resolveMap);
    return NextResponse.json({ status: "ok", ...summarize(runs) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
