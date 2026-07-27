import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { runMatchingFunnel, type CargoRequirement, type TonnageCandidate } from "@/lib/engine/matching/funnel";
import { enrichCandidate } from "@/lib/engine/matching/candidates";
import { buildTonnagePool } from "@/lib/engine/matching/pool";

export const runtime = "nodejs";
export const maxDuration = 60;

const Requirement = z.object({
  qty_mt: z.number().positive(),
  load_port: z.string().min(2),
  disch_port: z.string().min(2).optional(), // X2.5: without it survivors stay score-ranked, flagged
  laycan_from: z.string(),
  laycan_to: z.string(),
  stowage_factor: z.number().positive().optional(), // X2.4: without it volume check is skipped, flagged
  min_dwt: z.number().optional(),
  max_dwt: z.number().optional(),
  max_draft_m: z.number().optional(),
  max_age_y: z.number().optional(),
  needs_geared: z.boolean().optional(),
  needs_grain: z.boolean().optional(),
});

const Body = z.object({
  tenant_id: z.string().uuid(),
  cargo_order_id: z.string().uuid().optional(),
  acting_for: z.enum(["charterer", "owner", "broker"]).optional(), // X2.8 verdict seat
  requirement: Requirement,
});

/**
 * POST /api/matching/run — the deterministic funnel (SOW F4, Market-Execution
 * X2) over the MARKET-WIDE pool: the tenant's corroborated open tonnage ∪
 * released market_tonnage ∪ AIS-inferred openings, deduped by imo
 * (own > market > ais_inferred — a heard position always beats an inference).
 * Preserved: per-stage counts and every drop with its reason are stored on
 * the run. Survivors are TCE-ranked (required freight to owner's breakeven at
 * class TC; the old score is the tiebreaker), enriched from the reference
 * plane, and land in matching_candidates with outcome='proposed'.
 * Secret-gated (same convention as the other engine routes).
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
  const { tenant_id, cargo_order_id, acting_for, requirement } = parsed.data;
  const db = supabaseAdmin();

  try {
    const { pool, allImos, registry, counts } = await buildTonnagePool(db, tenant_id);

    const funnel = runMatchingFunnel(requirement as CargoRequirement, pool, { now: new Date(), acting_for });

    // ---- enrich survivors (fixture history from our own ledger)
    const fixtureCounts = new Map<number, number>();
    if (allImos.length) {
      const { data: fx, error: fxErr2 } = await db.from("fixtures").select("imo").eq("tenant_id", tenant_id).in("imo", allImos).not("imo", "is", null);
      if (fxErr2) throw new Error(`fixtures enrich: ${fxErr2.message}`);
      for (const f of fx ?? []) fixtureCounts.set(f.imo as number, (fixtureCounts.get(f.imo as number) ?? 0) + 1);
    }
    const enriched = funnel.survivors.map((s) => ({
      ...s,
      enrichment: {
        ...enrichCandidate(registry.get(s.imo as number) ?? null, fixtureCounts.get(s.imo as number) ?? 0),
        pool_source: s.pool_source ?? "own",
        be_freight_usd_mt: s.be_freight_usd_mt ?? null,
        voyage_days: s.voyage_days ?? null,
        tce_basis: s.tce_basis ?? null,
        inference_basis: s.evidence_refs?.[0] ?? null,
      },
    }));

    // ---- persist: run (with full preservation) + candidates
    const { data: run, error: runErr } = await db
      .from("matching_runs")
      .insert({
        tenant_id,
        cargo_order_id: cargo_order_id ?? null,
        requirement,
        stages: {
          ...funnel.stages,
          dropped: funnel.dropped.map((d) => ({ name: d.candidate.name, stage: d.stage, reason: d.reason })),
        },
        graph_version: enriched.find((s) => s.ballast_nm != null) ? "navore-routing/v1" : null,
      })
      .select("id")
      .single();
    if (runErr) throw new Error(`run insert: ${runErr.message}`);

    if (enriched.length) {
      const { error: candErr } = await db.from("matching_candidates").insert(
        enriched.map((s) => ({
          run_id: run.id,
          tenant_id,
          imo: s.imo ?? null,
          name: s.name,
          score: s.score,
          eta_date: s.eta_date ?? null,
          ballast_nm: s.ballast_nm != null ? Math.round(s.ballast_nm) : null,
          flags: s.flags,
          enrichment: s.enrichment,
        })),
      );
      if (candErr) throw new Error(`candidates insert: ${candErr.message}`);
    }

    await appendAuditLog(db, "matching:run", {
      tenant_id, cargo_order_id, run_id: run.id,
      pool: { own: counts.own, market: counts.market, ais_inferred: counts.ais_inferred },
      candidates_in: pool.length, survivors: enriched.length, dropped: funnel.dropped.length,
    });

    return NextResponse.json({
      run_id: run.id,
      stages: funnel.stages,
      verdict: funnel.verdict ?? null,
      dropped: funnel.dropped.map((d) => ({ name: d.candidate.name, stage: d.stage, reason: d.reason })),
      survivors: enriched.map((s) => ({
        name: s.name, imo: s.imo, dwt: s.dwt, score: s.score,
        be_freight_usd_mt: s.be_freight_usd_mt ?? null,
        voyage_days: s.voyage_days ?? null,
        idle_days: s.idle_days ?? null,
        eta_date: s.eta_date, ballast_nm: s.ballast_nm, flags: s.flags, enrichment: s.enrichment,
      })),
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
