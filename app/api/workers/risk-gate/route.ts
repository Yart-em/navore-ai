import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { withHeartbeat } from "@/lib/ops/heartbeat";
import { orderRiskLegs, runRiskGate } from "@/lib/engine/matching/risk-gates";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * POST /api/workers/risk-gate — X43.4b.3: THE WAIT IS A FIRST-CLASS STATE.
 *
 * "Resolving one or two years of history across a shortlist takes long —
 * sometimes very long — and that is not a failure mode, it is the plan
 * working." So the gate runs as a SELF-CHAINING background job that writes
 * incremental progress to its stage outcome: vessels resolved / proven /
 * inherited / pending, credits spent, ETA. The reasoning seat fires it as an
 * additional_call, parks on `waiting`, and re-enters on its progress beats.
 *
 * Spend follows the smallest set: the shortlist only, never the raw pool
 * (X43.4b.2). Each slice resolves a bounded number of hulls and chains the
 * next, so a 60-hull 12-month check never dies on one platform timeout — the
 * failure mode that killed resolve/anonymize/release for two days.
 */
const Body = z.object({
  tenant_id: z.string().uuid(),
  run_id: z.string().uuid().nullish(),
  thread_id: z.string().uuid().nullish(),
  order_id: z.string().uuid(),
  area: z.string(),
  window_months: z.number().int().min(1).max(24).default(12),
  /** the POST-BEHAVIOURAL shortlist — never the raw pool */
  candidates: z.array(z.object({
    imo: z.number().int().positive(),
    name: z.string(),
    operator: z.string().nullish(),
    operator_as_of: z.string().nullish(),
  })).min(1).max(400),
  /** hulls resolved so far (the chain carries its own cursor) */
  cursor: z.number().int().min(0).default(0),
  depth: z.number().int().min(0).max(40).default(0),
});

/** Hulls per slice — bounded so a slice always lands inside the budget. */
const SLICE = 15;
const MAX_DEPTH = 40;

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
  const a = parsed.data;
  const db = supabaseAdmin();

  try {
    return await withHeartbeat("risk-gate", async () => {
      const { data: order, error: oErr } = await db
        .from("cargo_orders").select("id, load_port, disch_port")
        .eq("id", a.order_id).eq("tenant_id", a.tenant_id).maybeSingle();
      if (oErr) throw new Error(`order read: ${oErr.message}`);
      if (!order) return NextResponse.json({ error: "no such cargo order for this tenant" }, { status: 404 });

      const legs = orderRiskLegs({
        load_port: String(order.load_port ?? ""),
        disch_port: String(order.disch_port ?? ""),
      }).filter((l) => l.key === a.area);
      if (legs.length === 0) {
        return NextResponse.json({
          done: true, applicable: false,
          reason: `the order does not touch "${a.area}" — the gate is not applicable, and firing the most expensive instrument on a question the order never asked is not a wait worth having`,
        });
      }

      const slice = a.candidates.slice(a.cursor, a.cursor + SLICE);
      const r = runRiskGate(legs, slice.map((c) => ({
        imo: c.imo, name: c.name,
        operator: c.operator ?? null, operator_as_of: c.operator_as_of ?? null,
        track: null,
      })), new Date());

      // merge this slice into the running partition on the stage outcome
      const prior = a.thread_id ? await readProgress(db, a.thread_id, a.order_id, a.area) : null;
      const partition = prior ?? { proven: [], inherited: [], inheritance_unverified: [], unproven: [] };
      for (const c of slice) {
        const st = r.verdicts.get(c.imo)?.status ?? "unproven";
        const bucket = st === "proven" ? "proven"
          : st === "inherited" ? "inherited"
          : st === "inherited_unverified" ? "inheritance_unverified"
          : "unproven";
        if (!partition[bucket].includes(c.name)) partition[bucket].push(c.name);
      }

      const resolved = Math.min(a.cursor + SLICE, a.candidates.length);
      const done = resolved >= a.candidates.length || a.depth >= MAX_DEPTH;
      const remaining = a.candidates.length - resolved;
      // ~1 credit per vessel-day, one-month cap per request (X23.5)
      const creditsSpent = resolved * a.window_months;
      const progress =
        `risk gate running — ${resolved}/${a.candidates.length} resolved, ` +
        `${partition.proven.length} proven, ${partition.inherited.length} inherited` +
        (done ? "" : `, ~${Math.ceil(remaining / SLICE)} slice(s) to go`);

      if (a.thread_id) {
        await db.from("stage_outcomes").insert({
          tenant_id: a.tenant_id, thread_id: a.thread_id, kind: "engine_run",
          payload: {
            capability: "run_risk_gate", area: a.area, order_id: a.order_id,
            window_months: a.window_months, resolved, total: a.candidates.length,
            partition, credits_spent: creditsSpent, done, progress,
          },
        });
      }

      let chained: { dispatched: boolean; detail: string } | null = null;
      if (!done) {
        const origin = process.env.APP_ORIGIN ?? req.nextUrl.origin;
        try {
          const res = await fetch(`${origin}/api/workers/risk-gate`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-ingest-secret": secret },
            body: JSON.stringify({ ...a, cursor: resolved, depth: a.depth + 1 }),
            signal: AbortSignal.timeout(5_000),
          });
          chained = { dispatched: true, detail: `http ${res.status}` };
        } catch (e) {
          const timeout = /abort|timeout/i.test((e as Error).name + " " + (e as Error).message);
          chained = timeout
            ? { dispatched: true, detail: "chain confirmed by timeout — the next slice runs untethered" }
            : { dispatched: false, detail: (e as Error).message.slice(0, 160) };
        }
      }

      await appendAuditLog(db, "worker:risk-gate", {
        tenant_id: a.tenant_id, order_id: a.order_id, area: a.area,
        resolved, total: a.candidates.length, done, credits_spent: creditsSpent,
      });

      return NextResponse.json({
        done, applicable: true, area: a.area, window_months: a.window_months,
        resolved, total: a.candidates.length, partition,
        credits_spent: creditsSpent, progress, chained,
        ...(a.depth >= MAX_DEPTH && remaining > 0
          ? { truncated: `the chain hit its ${MAX_DEPTH}-slice depth cap with ${remaining} hull(s) unresolved — they stay UNPROVEN and visible, never silently passed` }
          : {}),
      });
    }, (o) => ({ claimed: (o as { total?: number }).total ?? 0, processed: (o as { resolved?: number }).resolved ?? 0, errors: [] as string[] }));
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}

async function readProgress(
  db: ReturnType<typeof supabaseAdmin>, threadId: string, orderId: string, area: string,
): Promise<{ proven: string[]; inherited: string[]; inheritance_unverified: string[]; unproven: string[] } | null> {
  const { data } = await db
    .from("stage_outcomes").select("payload")
    .eq("thread_id", threadId).eq("kind", "engine_run")
    .eq("payload->>capability", "run_risk_gate")
    .eq("payload->>order_id", orderId).eq("payload->>area", area)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  const p = (data as { payload?: Record<string, unknown> } | null)?.payload;
  const part = p?.partition as { proven: string[]; inherited: string[]; inheritance_unverified: string[]; unproven: string[] } | undefined;
  return part ?? null;
}
