import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { secretEquals } from "@/lib/secret-compare";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { rerouteBoards, type BoardRerouteStats } from "@/lib/engine/matching/board-reroute";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/board-reroute — X49.4: damage control for the pre-sea-gate
 * boards (TIRYANDAFIL, 2026-08-13: cited off Chittagong as fitting a Tuapse
 * stem — GC 2,913 nm, by sea 5,286, ETA ~6 Sep on a spot cancelling; 87 of
 * 189 "willing" hulls understated by >400 nm, 40 ALREADY WRITTEN TO).
 * One-off, secret-gated, NO cron (the contact-dedup precedent: fired by ops,
 * re-invoked until the retract list is worked).
 *
 * Body: { tenant_id, dry_run?: boolean (DEFAULT TRUE — an apply is an
 * explicit `dry_run: false`), run_id?, since?, margin_nm?, margin_days?,
 * speed_kn? }.
 *
 * Semantics (lib/engine/matching/board-reroute.ts owns them):
 *   - over the tenant's OPEN boards (recent matching_runs whose order is
 *     still active), every candidate's free-position→load-port leg is
 *     re-routed through the PERMANENT sea_route_cache CACHE-ONLY — the
 *     worker NEVER spends vendor; a cache miss is reported `unverified`,
 *     never routed live;
 *   - the recomputed sea ETA is the X49.1 gate's own arithmetic
 *     (seaGateVerdict — reused, never reimplemented), verdict vs the run's
 *     cancelling (stated, the run-time synthesized stamp, or X49.3-
 *     synthesized anchored at the RUN's clock);
 *   - candidates whose stored (great-circle-flavored) ETA was optimistic by
 *     more than the margin (default >400 nm / >2 d) are listed per board;
 *   - the retract-first list: candidates already CONTACTED (outreach_log
 *     sent/approved) whose sea ETA cannot make the cancelling — hull,
 *     company/contact, the sea ETA vs the cancelling, the understated
 *     margin. The worker NEVER sends anything; the desk retracts before a
 *     reply catches it out;
 *   - dry_run writes nothing; an apply stamps `enrichment.sea_eta` (with
 *     its basis) on each rechecked candidate — the original GC numbers
 *     (eta_date, ballast_nm) are never overwritten;
 *   - idempotent: a re-run recomputes the same verdicts from the permanent
 *     cache and re-stamps the same sub-object.
 */

const Body = z.object({
  tenant_id: z.string().uuid(),
  dry_run: z.boolean().optional(),
  run_id: z.string().uuid().optional(),
  since: z.string().datetime().optional(),
  margin_nm: z.number().min(0).max(20000).optional(),
  margin_days: z.number().min(0).max(60).optional(),
  speed_kn: z.number().min(4).max(25).optional(),
});

export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 });

  try {
    const result = await withHeartbeat("board-reroute", async (): Promise<BoardRerouteStats> => {
      const db = supabaseAdmin();
      return rerouteBoards(db, parsed.data.tenant_id, {
        dryRun: parsed.data.dry_run ?? true,
        runId: parsed.data.run_id ?? null,
        since: parsed.data.since ?? null,
        marginNm: parsed.data.margin_nm,
        marginDays: parsed.data.margin_days,
        speedKn: parsed.data.speed_kn,
      });
    }, (s) => ({
      claimed: s.boards_scanned,
      processed: s.candidates_rechecked,
      failed: s.errors.length ? 1 : 0,
      errors: s.errors.slice(0, 10),
    }));
    return NextResponse.json({
      status: "ok",
      ...result,
      note: result.dry_run
        ? "DRY RUN — nothing written. Re-fire with dry_run:false to stamp enrichment.sea_eta."
        : "the sea_eta stamps ride enrichment; the original GC numbers stand. Work the retract list BEFORE a reply catches the citation out.",
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
