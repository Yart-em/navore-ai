import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { tenantScopedDb } from "@/lib/tenant-db";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { runLoopHop, LOOP_HOP_MS, type HopResult } from "@/lib/copilot/loop/run";

export const runtime = "nodejs";
// X55.4: 800 s (Fluid compute's ceiling, the same the tonnage-lane route
// carries) — the loop now AWAITS a lane phase as one instrument execution
// inside a hop (the chain relay is retired), so the 300 s ceiling would kill
// every phase-drive hop mid-await. LOOP_HOP_MS stays below this with the
// margin a step needs to land.
export const maxDuration = 800;

/**
 * /api/workers/loop-run — X51.1: ONE HOP of a resolution loop.
 *
 * The route is deliberately thin. It owns exactly one thing the library
 * cannot: the platform's 800 s ceiling (X55.4 — raised from 300 s because a
 * hop now awaits a lane phase end-to-end). Everything else — planning,
 * executing, budget checks, parking, composing — lives in
 * `lib/copilot/loop/*` where it is testable without a live model or a live
 * platform.
 *
 * The hop pattern is X42.18a's, applied to a loop instead of a fixed plan:
 * work until the ceiling nears, then re-fire itself with the state in the
 * DATABASE rather than in a hop body. A death costs one step, not a run.
 *
 * Body: { loop_id }.
 */
const Body = z.object({ loop_id: z.string().uuid() });

async function hop(loopId: string): Promise<HopResult> {
  // X52.3: the loop's state ledger runs on the service client (0119 makes
  // those writes service-only); everything the seat commissions runs on a
  // client RLS-scoped to the loop's tenant — constructed HERE, at the edge,
  // so the engine never holds an unscoped capability client.
  const db = supabaseAdmin();
  return runLoopHop(db, loopId, { hopDeadlineAt: Date.now() + LOOP_HOP_MS, capabilityDb: tenantScopedDb });
}

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body — loop_id required" }, { status: 400 });

  try {
    const result = await withHeartbeat("loop-run", () => hop(parsed.data.loop_id), (r: HopResult) => ({
      claimed: 1,
      processed: r.steps,
      failed: r.exit === "failed" ? 1 : 0,
      errors: r.exit === "failed" ? [r.note.slice(0, 200)] : [],
    }));
    return NextResponse.json({ status: "ok", ...result });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
