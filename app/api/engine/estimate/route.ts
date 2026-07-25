import { NextRequest, NextResponse } from "next/server";
import { estimate } from "@/lib/engine/voyage-v2/compose";
import { EstimateInputSchema } from "@/lib/engine/voyage-v2/schema";
import { VoyageRouteError } from "@/lib/engine/voyage-v2/route";
import { RoutingError } from "@/lib/engine/routing";
import { supabaseAdmin } from "@/lib/supabase-admin";
import type { ApRow } from "@/lib/engine/voyage-v2/insurance";

export const runtime = "nodejs";
export const maxDuration = 60;

/** Hull-value approximation by dwt band, flagged assumed (F8). */
function hullFromDwt(dwt: number): number {
  if (dwt < 40000) return 18e6;
  if (dwt < 70000) return 26e6;
  return 32e6;
}

/**
 * POST /api/engine/estimate — voyage-v2 deterministic estimator (SOW F6,
 * Voyage-Estimator-Spec). Secret-gated until auth is wired (same convention
 * as /api/engine/voyage). Body: EstimateInput (zod-validated at the boundary).
 * War risk: priced from the insurance_context AP table against actual JWC
 * sea-miles (F8); user-entered x.warAp/x.crewWar always win.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (req.headers.get("x-ingest-secret") !== secret) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = EstimateInputSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid EstimateInput", issues: parsed.error.issues.slice(0, 10) },
      { status: 400 },
    );
  }

  try {
    // F8: the AP table — latest quote per JWC zone, so the desk's own quotes
    // supersede the baseline the moment they land.
    let apTable: ApRow[] = [];
    let hullUsd = hullFromDwt(parsed.data.v.dwt);
    try {
      const { data } = await supabaseAdmin()
        .from("insurance_context")
        .select("jwc_area, war_risk_ap_pct, quote_date, source_ref")
        .order("quote_date", { ascending: false })
        .limit(50);
      const seen = new Set<string>();
      for (const row of data ?? []) {
        const zone = row.jwc_area as string;
        if (seen.has(zone)) continue;
        seen.add(zone);
        apTable.push({ zone, ap_pct: row.war_risk_ap_pct as number, quote_date: row.quote_date as string, source_ref: row.source_ref as string });
      }
    } catch {
      apTable = []; // DB down → engine runs without auto war-risk (manual x.* still applies)
    }

    const result = estimate(parsed.data, { insurance: { hull_usd: hullUsd, ap_table: apTable } });
    return NextResponse.json(result);
  } catch (e) {
    if (e instanceof VoyageRouteError || e instanceof RoutingError) {
      // spec §5.5: a leg we cannot price is a loud, typed failure — never a guess
      return NextResponse.json({ error: e.message, type: e.name }, { status: 422 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
