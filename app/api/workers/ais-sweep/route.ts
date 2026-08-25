import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { defaultProvider } from "@/lib/ais/provider";
import { runAisDiscoverySweep, runCommissionedSweep, runBasinSweep, dueResweeps, type SweepStats } from "@/lib/ais/sweep";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { fireLoopWake, WAKE_EVENTS } from "@/lib/copilot/loop/wake";

export const runtime = "nodejs";
export const maxDuration = 300;

// X11.2 heartbeat projection: claimed = basins swept, processed = stubs
// inserted+updated; budget-skipped basins are logged, not failures.
const sweepMap = (s: SweepStats) => ({ claimed: s.basins_swept.length, processed: s.stubs_inserted + s.stubs_updated, errors: s.errors });

/**
 * /api/workers/ais-sweep — the X14.1 discovery sweep, X42.20 doctrine-driven:
 * the standing run tiles the sweep_geometry circles (credit-capped, rotating
 * by day). POST {order_id} commissions the order's OWN sweep (X42.20b): the
 * order's reachability circle, fresh-coverage-skip, per-run cap with
 * rotation — then, at full coverage, a RESOLUTION LOOP owns the follow-up
 * (X55.4: the lane's chain relay is retired; the loop drives the phases, so
 * the run's candidates include what the order just saw). The cron run also
 * fires due T-5/T-2 re-sweeps. Distinct from /api/workers/ais (the per-IMO
 * verifier) by design. Without DATALASTIC_API_KEY it fails closed loudly.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const Body = z.object({
    order_id: z.string().uuid().optional(),
    kind: z.string().max(20).optional(),
    depth: z.number().int().min(0).max(80).optional(),
    // X14.1c: the BASIN variant — a doctrine-circle sweep by name, no order
    basin: z.string().min(1).max(80).optional(),
    mode: z.enum(["monitoring", "census"]).optional(),
  });
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });

  try {
    if (parsed.data.basin) {
      // X14.1c: sweep the doctrine rows the basin name resolves to. The named
      // refusal rides the response — a bogus basin never silently sweeps nothing
      // (200 with status "refused", the not_configured idiom: loud in the body).
      const db = supabaseAdmin();
      const provider = await defaultProvider();
      const mode = parsed.data.mode ?? "monitoring";
      const result = await withHeartbeat("ais-sweep", () => runBasinSweep(db, provider, parsed.data.basin!, mode, { budgetMs: 240_000 }), (r) => ({
        claimed: r.swept.length + r.deferred.length, processed: r.discovered, errors: [...r.stats.errors, ...r.notes].slice(0, 10),
      }));
      return NextResponse.json({
        status: result.refusal ? "refused" : "ok",
        worker_mode: "basin",
        basin: result.basin, sweep_mode: result.mode, resolved: result.resolved, matched: result.matched,
        refusal: result.refusal, circles: result.circles,
        swept: result.swept, deferred: result.deferred, discovered: result.discovered,
        tiles_fresh_skipped: result.stats.tiles_fresh_skipped,
        notes: result.notes, errors: result.stats.errors,
      });
    }

    if (parsed.data.order_id) {
      // X42.20(b): the order pays for its own eyes, bounded
      const db = supabaseAdmin();
      const { data: order, error } = await db
        .from("cargo_orders")
        .select("id, tenant_id, load_port, laycan_from, laycan_to, terms, sweep_log, reach_radius_nm, reach_inputs, reach_basins, status")
        .eq("id", parsed.data.order_id)
        .maybeSingle();
      if (error) throw new Error(`order read: ${error.message}`);
      if (!order) return NextResponse.json({ error: `order ${parsed.data.order_id} not found` }, { status: 404 });
      const provider = await defaultProvider();
      const result = await withHeartbeat("ais-sweep", () => runCommissionedSweep(db, provider, order, { kind: parsed.data.kind ?? "register", budgetMs: 240_000 }), (r) => ({
        claimed: r.swept.length, processed: r.discovered, errors: [...r.stats.errors, ...r.notes].slice(0, 10),
      }));
      const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;

      // X42.33(c): the WHOLE circle gets tiled — while tiles remain, the next
      // slice fires on the sweep_log cursor (cascade doctrine: an awaited
      // timeout IS the dispatch confirmation). The lane re-runs only when the
      // circle is COMPLETE — a partial picture never prices.
      let chain: { dispatched: boolean; detail: string } | null = null;
      if (result.remaining > 0 && (parsed.data.depth ?? 0) < 60) {
        try {
          const res = await fetch(`${origin}/api/workers/ais-sweep`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-ingest-secret": secret },
            body: JSON.stringify({ order_id: order.id, kind: "chain", depth: (parsed.data.depth ?? 0) + 1 }),
            signal: AbortSignal.timeout(5_000),
          });
          chain = { dispatched: true, detail: `http ${res.status}` };
        } catch (e) {
          const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
          chain = timeout
            ? { dispatched: true, detail: "dispatch confirmed by timeout — the next slice runs untethered" }
            : { dispatched: false, detail: (e as Error).message.slice(0, 200) };
        }
      }

      // then the resolution continues — X55.4: the lane's phase relay is
      // retired, so this cascade no longer fires the bare worker (a start
      // phase with nobody driving the follow-ons). A live loop over the order
      // is woken by the sweep_complete event below and drives the lane itself;
      // a completed circle with NO live loop starts one here, so the freshly
      // tiled circle still becomes a board. Only at full coverage (X42.33c) —
      // or when the chain itself failed to dispatch.
      let lane: { dispatched: boolean; detail: string } = { dispatched: false, detail: result.remaining > 0 && chain?.dispatched ? "deferred — the chain is still tiling the circle" : "not attempted" };
      if (result.remaining === 0 || chain?.dispatched === false) {
        try {
          const { data: live } = await db
            .from("resolution_loops")
            .select("id")
            .eq("tenant_id", order.tenant_id)
            .eq("cargo_order_id", order.id)
            .in("status", ["running", "parked"])
            .limit(1);
          if ((live ?? []).length > 0) {
            lane = { dispatched: true, detail: `a live resolution loop (${String(live![0].id).slice(0, 8)}) owns this order — the sweep_complete wake below hands it the completed circle, and it drives the lane's phases (X55.4)` };
          } else {
            const { startResolutionLoop } = await import("@/lib/copilot/loop/run");
            const started = await startResolutionLoop({ db, tenant_id: order.tenant_id as string, cargo_order_id: order.id as string });
            lane = { dispatched: started.dispatched, detail: `resolution loop ${started.loop_id.slice(0, 8)} ${started.dispatched ? "dispatched" : "queued for the wake dispatcher"} — the circle is complete; the loop drives the lane (X55.4). ${started.detail}` };
          }
        } catch (e) {
          lane = { dispatched: false, detail: `loop start failed: ${(e as Error).message.slice(0, 160)}` };
        }
      }
      // X51.2: a loop parked on this circle wakes when the circle is DONE —
      // not on the next cron tick. The same event mechanism X50.2 uses to
      // demote hourly crons also un-parks reasoning; a wake with nothing
      // waiting is a no-op, so this is unconditional and cheap.
      let loopWake: { dispatched: boolean; detail: string } | null = null;
      if (result.remaining === 0) {
        loopWake = await fireLoopWake(WAKE_EVENTS.sweep_complete, order.id);
      }
      return NextResponse.json({
        status: "ok", mode: "commissioned", kind: result.kind, order_id: result.order_id,
        circle: result.circle, tiles_total: result.tiles_total,
        tiles_swept_total: result.tiles_swept_total, coverage_pct: result.coverage_pct, remaining: result.remaining,
        covered_fresh: result.covered_fresh,
        swept: result.swept, deferred: result.deferred, discovered: result.discovered,
        tiles_fresh_skipped: result.stats.tiles_fresh_skipped,
        notes: result.notes, errors: result.stats.errors, chain, lane_rerun: lane, loop_wake: loopWake,
      });
    }

    const stats = await withHeartbeat("ais-sweep", () => runAisDiscoverySweep(undefined, { smallTonnageOnly: req.nextUrl.searchParams.get("small") === "1" }), sweepMap);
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
    const stats = await withHeartbeat("ais-sweep", () => runAisDiscoverySweep(undefined, { smallTonnageOnly: req.nextUrl.searchParams.get("small") === "1" }), sweepMap);
    // X42.20(b): the cron's second job — the due T-5/T-2 re-sweeps, each
    // (order, kind) exactly once, bounded per run and named
    const db = supabaseAdmin();
    const due = await dueResweeps(db, new Date(), 5).catch((e) => {
      stats.errors.push(`due-resweep scan: ${(e as Error).message}`);
      return [];
    });
    const commissioned: { order_id: string; kind: string; swept: number; discovered: number }[] = [];
    if (due.length) {
      const provider = await defaultProvider();
      for (const d of due) {
        const r = await runCommissionedSweep(db, provider, d.order, { kind: d.kind });
        commissioned.push({ order_id: d.order.id, kind: d.kind, swept: r.swept.length, discovered: r.discovered });
        stats.errors.push(...r.stats.errors.slice(0, 3));
      }
    }
    return NextResponse.json({ status: "ok", ...stats, resweeps_commissioned: commissioned });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
