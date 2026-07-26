import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { runMatchingFunnel, type CargoRequirement } from "@/lib/engine/matching/funnel";
import { enrichCandidate, toCandidate, type OpenTonnageRow } from "@/lib/engine/matching/candidates";

export const runtime = "nodejs";
export const maxDuration = 60;

const Requirement = z.object({
  qty_mt: z.number().positive(),
  load_port: z.string().min(2),
  laycan_from: z.string(),
  laycan_to: z.string(),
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
  requirement: Requirement,
});

/**
 * POST /api/matching/run — the deterministic F4 funnel over the tenant's
 * corroborated open tonnage. Preserved: per-stage counts and every drop with
 * its reason are stored on the run. Survivors are enriched from the reference
 * plane (sanctions status, fixture history) and land in matching_candidates
 * with outcome='proposed' — the precision-against-reality hook.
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
  const { tenant_id, cargo_order_id, requirement } = parsed.data;
  const db = supabaseAdmin();

  try {
    // ---- candidates from the corroborated plane (never raw messages)
    const { data: openRows, error: openErr } = await db
      .from("open_tonnage_current")
      .select("imo, vessel_name, dwt, vessel_class, current_score, last_seen_at")
      .eq("tenant_id", tenant_id)
      .order("current_score", { ascending: false })
      .limit(200);
    if (openErr) throw new Error(`open tonnage fetch: ${openErr.message}`);

    const imos = (openRows ?? []).map((r) => r.imo).filter((x): x is number => x != null);
    const registry = new Map<number, Record<string, unknown>>();
    if (imos.length) {
      const { data: vessels } = await db
        .from("vessels")
        .select("imo, built_year, dwt, geared, grain_fitted, vessel_class, sanctions_status, sanctions_checked_at")
        .in("imo", imos);
      for (const v of vessels ?? []) registry.set(v.imo as number, v);
    }

    // latest open_tonnage evidence payload per imo (for the open position text)
    const latestPayload = new Map<number, { load_port?: string | null; subject?: string | null }>();
    if (imos.length) {
      const { data: ev } = await db
        .from("evidence")
        .select("imo, payload, observed_at")
        .eq("tenant_id", tenant_id)
        .eq("fact_type", "open_tonnage")
        .in("imo", imos)
        .order("observed_at", { ascending: false })
        .limit(500);
      for (const row of ev ?? []) {
        if (row.imo != null && !latestPayload.has(row.imo)) {
          latestPayload.set(row.imo, (row.payload ?? {}) as { load_port?: string | null; subject?: string | null });
        }
      }
    }

    const candidates = (openRows ?? []).map((r) =>
      toCandidate(r as OpenTonnageRow, latestPayload.get(r.imo as number) ?? null, registry.get(r.imo as number) ?? null),
    );

    const funnel = runMatchingFunnel(requirement as CargoRequirement, candidates, { now: new Date() });

    // ---- enrich survivors (fixture history from our own ledger)
    const fixtureCounts = new Map<number, number>();
    if (imos.length) {
      const { data: fx } = await db.from("fixtures").select("imo").eq("tenant_id", tenant_id).in("imo", imos).not("imo", "is", null);
      for (const f of fx ?? []) fixtureCounts.set(f.imo as number, (fixtureCounts.get(f.imo as number) ?? 0) + 1);
    }
    const enriched = funnel.survivors.map((s) => ({
      ...s,
      enrichment: enrichCandidate(registry.get(s.imo as number) ?? null, fixtureCounts.get(s.imo as number) ?? 0),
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
      candidates_in: candidates.length, survivors: enriched.length, dropped: funnel.dropped.length,
    });

    return NextResponse.json({
      run_id: run.id,
      stages: funnel.stages,
      dropped: funnel.dropped.map((d) => ({ name: d.candidate.name, stage: d.stage, reason: d.reason })),
      survivors: enriched.map((s) => ({
        name: s.name, imo: s.imo, dwt: s.dwt, score: s.score,
        eta_date: s.eta_date, ballast_nm: s.ballast_nm, flags: s.flags, enrichment: s.enrichment,
      })),
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
