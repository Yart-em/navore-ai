import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { recordAuthRejection } from "@/lib/ops/auth-events";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { runChainHop, ChainHopBody } from "@/lib/chat/chain";
import { withHeartbeat } from "@/lib/ops/heartbeat";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * /api/workers/chat-turn — the DETACHED turn processor, X42.18(a) chained.
 * The turn is a self-chaining hop sequence (lib/chat/chain.ts): PLAN →
 * SOURCE×n → REPLAN? → COMPOSE, each hop its own fresh 300 s invocation,
 * each hop's results persisted (turn_id-tagged) before it ends so a killed
 * hop RESUMES. The client-facing POST /api/chat/turn is a thin proxy that
 * dispatches hop=plan and answers 202 — the reply lands in the thread when
 * the chain completes (the closed-tab contract of 2026-07-29, kept).
 *
 * Auth: server-to-server only (x-ingest-secret). tenant_id arrives from the
 * AUTHENTICATED ask at the proxy (or from the previous hop, same trust) and
 * prepareTurn re-binds it to the thread's row before anything runs. The
 * control plane writes carry explicit tenant filters (store.ts), and since
 * X52.3 capability execution runs on a client RLS-scoped to the turn's
 * tenant (lib/tenant-db.ts) — the service role no longer serves a turn's
 * reads, so RLS and the security_invoker views filter as they do at the
 * proxy edge.
 * X12.6: the "chat-turn" heartbeat lives here, one worker_runs row PER HOP —
 * intermediate hops write rows_failed NULL (excluded from the degrade rate,
 * the inspection-turn convention); only the terminal hop writes 0/1, so the
 * copilot_degraded detector reads TURNS, not hops.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    await recordAuthRejection(supabaseAdmin(), "/api/workers/chat-turn", "bad x-ingest-secret");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const parsed = ChainHopBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid chain hop body", issues: parsed.error.issues.slice(0, 6) }, { status: 400 });
  }
  const body = parsed.data;

  const admin = supabaseAdmin();
  // X20.1, per hop: the pending marker is stamped at RECEIPT (the hops
  // restamp with per-hop progress) — a reloaded client reads "answer in
  // progress" from the thread itself, never from a tab
  await admin.from("chat_threads")
    .update({ turn_marker: { status: "running", started_at: new Date().toISOString(), hop: body.hop, hop_index: body.hop_index + 1, turn_id: body.turn_id } })
    .eq("id", body.thread_id).eq("tenant_id", body.tenant_id)
    .then(({ error }) => { if (error) console.warn(`turn_marker write failed: ${error.message}`); });

  const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;
  try {
    const result = await withHeartbeat("chat-turn", () => runChainHop(admin, { origin, secret }, body), (r) => ({
      processed: 1,
      // only the TERMINAL hop counts toward the degrade rate; intermediate
      // hops are excluded (null) or the rate reads hops instead of turns
      failed: r.terminal == null ? null : (!r.terminal.ok || r.terminal.degraded ? 1 : 0),
      errors: r.warnings.slice(0, 10),
    }));
    return NextResponse.json({ status: "ok", hop: result.hop, label: result.label, next: result.next, terminal: result.terminal, warnings: result.warnings.slice(0, 20) });
  } catch (e) {
    const message = (e as Error).message;
    // mirror the proxy's own mapping: bad input is a 400, never a server fault
    if (/^budget_tokens \d+ is below the floor/.test(message) || /context budget \d+ cannot hold/.test(message)) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    // a hop that THREW leaves the marker running — the client's stale-marker
    // honesty line is the designed rendering of exactly this case. Name it
    // on the marker so the failure is explicable in one read.
    await admin.from("chat_threads")
      .update({ turn_marker: { status: "failed", finished_at: new Date().toISOString(), note: `hop ${body.hop} threw: ${message.slice(0, 240)}` } })
      .eq("id", body.thread_id).eq("tenant_id", body.tenant_id)
      .then(({ error }) => { if (error) console.warn(`turn_marker write failed: ${error.message}`); });
    return NextResponse.json({ error: message, hop: body.hop }, { status: 500 });
  }
}
