import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { assembleVerdict, weightedMomentum, type VerdictInput } from "@/lib/signals/verdict";
import { computeNegoLead } from "@/lib/signals/nego-lead";

export const runtime = "nodejs";
export const maxDuration = 30;

const Body = z.object({
  market_cell_id: z.number(),
  seat: z.enum(["charterer", "owner"]).optional(),
  /** When set with tenant_id, the verdict's flip condition is registered for the watcher (X4.4). */
  register_flip: z.boolean().optional(),
  tenant_id: z.string().uuid().optional(),
  desk_id: z.string().uuid().optional(),
});

/**
 * POST /api/signals/verdict — the timing verdict (Market-Execution-SOW X4.4):
 * level + momentum + nego_lead + pressure + event_risk, deterministically
 * assembled (the LLM narrates, never computes). forward stays null until
 * procured (X4.5). The stance quotes its own hit rate (X4.6). Secret-gated.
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
  const b = parsed.data;
  const db = supabaseAdmin();

  try {
    const cellId = b.market_cell_id;

    // ---- level (the fitted model; readers never fit on the fly) ----
    const { data: model } = await db
      .from("signals_models")
      .select("level_usd_mt, sigma, basis, note, fitted_at")
      .eq("market_cell_id", cellId)
      .maybeSingle();

    // ---- momentum (7d of published snapshots, time-weighted) ----
    const since7 = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const { data: snaps } = await db
      .from("market_index_snapshots")
      .select("level, computed_at")
      .eq("market_cell_id", cellId)
      .eq("is_published", true)
      .gte("computed_at", since7)
      .order("computed_at", { ascending: true });
    // τ: THE definition is the SQL function (war-risk shrunk), same as the fit.
    const { data: tauRaw } = await db.rpc("effective_half_life_hours", { p_market_cell_id: cellId });
    const tau = Number(tauRaw);
    const momentum = weightedMomentum(
      (snaps ?? []).map((s) => ({ at: s.computed_at as string, level: s.level as number })),
      new Date(),
      Number.isFinite(tau) && tau > 0 ? tau : 96,
    );

    // ---- the cell's route, for nego-lead / pressure / event risk ----
    const { data: lane } = await db
      .from("market_cell_lanes")
      .select("vessel_class, load_region, disch_region")
      .eq("market_cell_id", cellId)
      .maybeSingle();

    let negoLead: VerdictInput["nego_lead"] = null;
    let pressure: VerdictInput["pressure"] = null;
    let eventRisk: VerdictInput["event_risk"] = null;
    if (lane) {
      const [{ data: negos }, { data: dones }, { data: cargoes }, { data: tonnage }, { data: risks }] = await Promise.all([
        db.from("market_negos").select("load_port, disch_port, levels, last_event_at").eq("is_released", true).limit(500),
        db.from("market_fixtures").select("load_port, disch_port, rate_value, released_at").eq("is_released", true).not("rate_value", "is", null).limit(500),
        db.from("market_cargoes").select("load_port, disch_port").eq("is_released", true).limit(5000),
        db.from("market_tonnage").select("open_port, vessel_class").eq("is_released", true).limit(5000),
        db.from("route_risk_events").select("severity, topic").or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`).limit(200),
      ]);
      // region→port membership for this lane's rows (regions, not raw text)
      const { resolveRegion } = await import("@/lib/market-cells");
      const inLane = (load: string | null, disch: string | null) =>
        resolveRegion(load) === lane.load_region && resolveRegion(disch) === lane.disch_region;

      const levels = (negos ?? [])
        .filter((n) => inLane(n.load_port as string | null, n.disch_port as string | null))
        .flatMap((n) => ((n.levels ?? []) as { value?: number; occurred_at?: string }[]))
        .filter((l) => typeof l.value === "number" && l.occurred_at)
        .map((l) => ({ value: l.value as number, at: String(l.occurred_at) }));
      const laneDones = (dones ?? []).filter((d) => inLane(d.load_port as string | null, d.disch_port as string | null));
      const lastDone = laneDones.length
        ? { value: laneDones[0].rate_value as number, at: String(laneDones[0].released_at) }
        : null;
      // only compute when the route actually has nego activity
      if (levels.length || laneDones.length) negoLead = computeNegoLead(levels, lastDone);

      const cargN = (cargoes ?? []).filter((c) => inLane(c.load_port as string | null, c.disch_port as string | null)).length;
      const tonN = (tonnage ?? []).filter(
        (t) => resolveRegion(t.open_port as string) === lane.load_region &&
          (!t.vessel_class || String(t.vessel_class).toLowerCase() === String(lane.vessel_class).toLowerCase()),
      ).length;
      pressure = {
        ratio: tonN > 0 ? Math.round((cargN / tonN) * 1000) / 1000 : null,
        cargoes: cargN,
        tonnage: tonN,
        note: `market-wide counts (released plane), n=${cargN + tonN}${cargN + tonN < 10 ? " — direction, not a forecast" : ""}`,
      };

      const cellRisks = (risks ?? []).filter((r) => typeof r.severity === "number");
      eventRisk = {
        severity_sum: cellRisks.reduce((a, r) => a + (r.severity as number), 0),
        topics: [...new Set(cellRisks.map((r) => String(r.topic ?? "risk")))],
      };
    }

    // ---- hit rate (X4.6: the verdict quotes its own record) ----
    const { data: preds } = await db
      .from("signals_predictions")
      .select("hit")
      .eq("market_cell_id", cellId)
      .not("evaluated_at", "is", null)
      .limit(100);
    const evaluated = (preds ?? []).filter((p) => p.hit !== null);
    const hitRate = evaluated.length
      ? { hits: evaluated.filter((p) => p.hit === true).length, n: evaluated.length }
      : null;

    const verdict = assembleVerdict(
      {
        cell_id: String(cellId),
        level: {
          value: model?.level_usd_mt ?? null,
          sigma: model?.sigma ?? null,
          basis: (model?.basis as "cell" | "basin" | "none") ?? "none",
          note: model?.note ?? "no fitted model for this cell yet — direction only",
        },
        momentum: momentum.slope_pct_week != null ? momentum : null,
        nego_lead: negoLead,
        pressure,
        event_risk: eventRisk,
        hit_rate: hitRate,
        now: new Date(),
      },
      b.seat ?? "charterer",
    );

    // ---- register the flip condition (X4.4: the watcher consumes) ----
    let flip_id: string | null = null;
    if (b.register_flip && b.tenant_id && verdict.flip_condition) {
      const { data: flip, error: flipErr } = await db
        .from("flip_conditions")
        .insert({
          tenant_id: b.tenant_id,
          desk_id: b.desk_id ?? null,
          kind: verdict.flip_condition.kind,
          params: {
            metric: verdict.flip_condition.metric,
            op: "moves_beyond_pct",
            value: verdict.flip_condition.threshold_pct,
            reference_level: verdict.flip_condition.reference_level,
            market_cell_id: cellId,
            note: verdict.flip_condition.note,
          },
        })
        .select("id")
        .single();
      if (flipErr) throw new Error(`flip registration: ${flipErr.message}`);
      flip_id = flip.id;
    }

    await appendAuditLog(db, "signals:verdict", { cell_id: cellId, direction: verdict.direction, flip_id });
    return NextResponse.json({ ...verdict, flip_id });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
