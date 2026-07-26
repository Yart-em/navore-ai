import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { runMatchingFunnel, type CargoRequirement, type TonnageCandidate } from "@/lib/engine/matching/funnel";
import { enrichCandidate, toCandidate, matchPortCode, type OpenTonnageRow } from "@/lib/engine/matching/candidates";
import { resolvePositionText } from "@/lib/engine/matching/ranges";
import { inferOpeningsFromPortCalls } from "@/lib/engine/matching/ais-openings";
import { vesselKey } from "@/lib/market/identity";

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
    // ---- pool sources (X2: market-wide) ----
    const { data: openRows, error: openErr } = await db
      .from("open_tonnage_current")
      .select("imo, vessel_name, dwt, vessel_class, current_score, last_seen_at")
      .eq("tenant_id", tenant_id)
      .order("current_score", { ascending: false })
      .limit(200);
    if (openErr) throw new Error(`open tonnage fetch: ${openErr.message}`);

    const { data: marketRows, error: mktErr } = await db
      .from("market_tonnage")
      .select("imo, vessel_name, dwt, vessel_class, open_port, open_date, corroboration_n")
      .eq("is_released", true)
      .order("released_at", { ascending: false }) // deterministic pool: freshest released position wins the dedupe
      .limit(500);
    if (mktErr) throw new Error(`market tonnage fetch: ${mktErr.message}`);

    const { data: portCalls, error: pcErr } = await db
      .from("port_calls")
      .select("imo, port, first_seen_at, last_seen_at, departed_at")
      .is("departed_at", null)
      .order("last_seen_at", { ascending: false })
      .limit(2000);
    if (pcErr) throw new Error(`port calls fetch: ${pcErr.message}`);

    // ---- reference plane for every pool imo (registry enrichment) ----
    const ownImos = (openRows ?? []).map((r) => r.imo).filter((x): x is number => x != null);
    const marketImos = (marketRows ?? []).map((r) => r.imo).filter((x): x is number => x != null);
    const aisImos = (portCalls ?? []).map((r) => r.imo).filter((x): x is number => x != null);
    const allImos = [...new Set([...ownImos, ...marketImos, ...aisImos])];
    const registry = new Map<number, Record<string, unknown>>();
    if (allImos.length) {
      const { data: vessels, error: vErr } = await db
        .from("vessels")
        .select("imo, name, built_year, dwt, geared, grain_fitted, vessel_class, sanctions_status, sanctions_checked_at")
        .in("imo", allImos);
      if (vErr) throw new Error(`vessels enrich: ${vErr.message}`); // silent degradation is not an option
      for (const v of vessels ?? []) registry.set(v.imo as number, v);
    }

    // latest open_tonnage evidence payload per imo (own rows: position text + open date)
    const latestPayload = new Map<number, { load_port?: string | null; subject?: string | null; laycan_from?: string | null }>();
    if (ownImos.length) {
      const { data: ev, error: evErr2 } = await db
        .from("evidence")
        .select("imo, payload, observed_at")
        .eq("tenant_id", tenant_id)
        .eq("fact_type", "open_tonnage")
        .eq("quarantined", false)
        .in("imo", ownImos)
        .order("observed_at", { ascending: false })
        .limit(500);
      if (evErr2) throw new Error(`evidence payload fetch: ${evErr2.message}`);
      for (const row of ev ?? []) {
        if (row.imo != null && !latestPayload.has(row.imo)) {
          latestPayload.set(row.imo, (row.payload ?? {}) as { load_port?: string | null; subject?: string | null; laycan_from?: string | null });
        }
      }
    }

    // ---- assemble the pool: own > market > ais_inferred, deduped by VESSEL
    // IDENTITY (imo when linked, else name+dwt-band — a name-only vessel must
    // not enter twice through two identity shapes)
    const seenKeys = new Set<string>();
    const seen = (c: { imo?: number; name: string; dwt: number | null }): boolean => {
      const k = vesselKey({ imo: c.imo ?? null, name: c.name, dwt: c.dwt });
      if (!k) return false; // no identity → cannot dedupe, keep (loud downstream)
      if (seenKeys.has(k)) return true;
      seenKeys.add(k);
      return false;
    };
    const pool: TonnageCandidate[] = [];
    for (const r of openRows ?? []) {
      const c = toCandidate(r as OpenTonnageRow, latestPayload.get(r.imo as number) ?? null, registry.get(r.imo as number) ?? null);
      c.pool_source = "own";
      if (seen(c)) continue;
      pool.push(c);
    }
    for (const r of marketRows ?? []) {
      const reg = r.imo != null ? registry.get(r.imo) : null;
      // X2/X2.6: the market plane carries FREE TEXT positions ("SANTOS",
      // "ECSA") — resolve them like the own path does, or the whole market
      // pool lands at score 0 "unverifiable" (bug-bounty HIGH).
      const position = resolvePositionText(r.open_port as string | null, matchPortCode);
      const candidate: TonnageCandidate = {
        imo: r.imo ?? undefined,
        name: r.vessel_name ?? "unknown",
        dwt: r.dwt ?? null,
        vessel_class: r.vessel_class ?? undefined,
        built_year: (reg?.built_year as number | undefined) ?? undefined,
        draft_m: (reg?.draft_m as number | undefined) ?? undefined,
        geared: (reg?.geared as boolean | undefined) ?? undefined,
        grain_fitted: (reg?.grain_fitted as boolean | undefined) ?? undefined,
        open_port: position?.kind === "port" ? position.code : undefined,
        open_ports: position?.kind === "range" ? position.codes : undefined,
        open_position_kind: position?.kind,
        open_date: r.open_date ?? undefined,
        open_date_source: r.open_date ? "sourced" : "assumed",
        // the market plane carries corroboration, not a ledger confidence —
        // neutral 0.5 and the tiebreaker says so (assumed, never fabricated)
        confidence: 0.5,
        pool_source: "market",
      };
      if (seen(candidate)) continue;
      pool.push(candidate);
    }
    for (const o of inferOpeningsFromPortCalls(portCalls ?? [])) {
      const reg = registry.get(o.imo);
      const candidate: TonnageCandidate = {
        imo: o.imo,
        name: (reg?.name as string | undefined) ?? `imo ${o.imo}`,
        dwt: (reg?.dwt as number | undefined) ?? null,
        vessel_class: (reg?.vessel_class as string | undefined) ?? undefined,
        built_year: (reg?.built_year as number | undefined) ?? undefined,
        draft_m: (reg?.draft_m as number | undefined) ?? undefined,
        geared: (reg?.geared as boolean | undefined) ?? undefined,
        grain_fitted: (reg?.grain_fitted as boolean | undefined) ?? undefined,
        open_port: o.open_port,
        open_position_kind: "port",
        open_date: o.open_date,
        open_date_source: "assumed", // inference, flagged end to end (X2.7)
        confidence: 0.3,             // the floor — a heard position always outranks an inference
        pool_source: "ais_inferred",
        evidence_refs: [o.basis],
      };
      if (seen(candidate)) continue;
      pool.push(candidate);
    }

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
      pool: { own: openRows?.length ?? 0, market: marketRows?.length ?? 0, ais_inferred: pool.filter((c) => c.pool_source === "ais_inferred").length },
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
