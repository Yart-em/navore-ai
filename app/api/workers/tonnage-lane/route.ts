import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { runLaneForOrder } from "@/lib/engine/matching/lane-run";
import { fireLoopWake, WAKE_EVENTS } from "@/lib/copilot/loop/wake";

export const runtime = "nodejs";
// X44.13(d): 800 s (Fluid compute's ceiling) — the 300 s assumption killed
// five price attempts in a row at basin scale (19k-hull circle) even after
// the vendor skip and both compose folds; each fix moved the wall to the
// next stage. golden-QA loop 4: the folds became the price-phase SLICER —
// each slice gets its own 800 s, and the window (not the ceiling) bounds
// what one invocation composes.
export const maxDuration = 800;

const Body = z.object({
  tenant_id: z.string().uuid(),
  cargo_order_id: z.string().uuid(),
  /** the charterer's freight idea ($/mt) — overrides the order's terms copy */
  freight_idea_usd_mt: z.number().positive().optional(),
  /** false → compute and return without persisting matching_runs (dry run) */
  persist: z.boolean().default(true),
  /** phased execution (SOW background-continuation rule): each phase is a
   *  separate invocation with its own platform budget. Omitted = "start".
   *  X55.4: the phase is ALWAYS the caller's choice now — the lane does the
   *  work named and returns the `next` call spec; the resolution loop drives
   *  (the chain relay is retired). */
  phase: z.enum(["start", "enrich", "price"]).optional(),
  depth: z.number().int().min(0).max(12).optional(),
  /** loop-3 residual #1 / X49.4: the per-run answered-empty pro-poll
   *  exclusion, threaded by the caller across the enrich slices (the enrich
   *  response carries the union in `next.answered_empty`; a fresh run starts
   *  with the empty set) */
  answered_empty: z.array(z.number().int().positive()).max(2000).optional(),
  /** golden-QA loop 4: the price phase's WINDOW index (0-based) — the fold
   *  became a slicer; the response's `next.lane_slice` carries it
   *  call-to-call, so a driven slice lands on its window. */
  lane_slice: z.number().int().min(0).max(12).optional(),
  /** golden-QA loop 4: the run-row id slice 0 minted, threaded call-to-call
   *  so every slice's candidates FK to the ONE run. Slice 0 with none mints
   *  a fresh run (a whole new run is the desk's intent then). */
  run_id: z.string().uuid().optional(),
});

/**
 * POST /api/workers/tonnage-lane — the HTTP door to the X40 lane.
 *
 * X43.1: the lane itself now lives in `lib/engine/matching/lane-run.ts` so
 * chat can execute the SAME path in-process (no fetch, no second
 * implementation). This route is the thin adapter: auth, parse, delegate.
 *
 * X55.4: ONE PHASE PER CALL. The route executes exactly the phase named in
 * the body and returns its outcome (non-terminal answers carry `next` — the
 * drive-forward call spec); no phase self-dispatches its successor. The
 * resolution loop is the driver (the X44 chain relay and the chain-watch
 * cron are retired); a manual caller drives the same way — call, read
 * `next`, call again.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }
  try {
    const r = await runLaneForOrder(supabaseAdmin(), { ...parsed.data, origin: req.nextUrl.origin });
    // X51.2: a loop parked on this board wakes when the board LANDS. The lane
    // answers 202 while its phases are mid-drive, so only a terminal body
    // fires the event — a wake on a partial board would hand the seat a
    // half-priced run.
    const body = r.body as Record<string, unknown>;
    const stillRunning = r.status === 202 || body?.status === "in_progress" || body?.status === "composing";
    let loopWake: { dispatched: boolean; detail: string } | null = null;
    if (!stillRunning) {
      loopWake = await fireLoopWake(WAKE_EVENTS.board_ready, parsed.data.cargo_order_id);
    }
    return NextResponse.json(loopWake ? { ...body, loop_wake: loopWake } : body, { status: r.status });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
