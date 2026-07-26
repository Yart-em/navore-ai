import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { estimate } from "@/lib/engine/voyage-v2/compose";
import { FxError, fetchFxRate } from "@/lib/engine/voyage-v2/fx";
import { EstimateInputSchema } from "@/lib/engine/voyage-v2/schema";
import { VoyageRouteError } from "@/lib/engine/voyage-v2/route";
import { RoutingError } from "@/lib/engine/routing";
import { fetchInsurancePrelude } from "@/lib/engine/voyage-v2/ap-table";

export const runtime = "nodejs";
export const maxDuration = 60;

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
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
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
    const insurance = await fetchInsurancePrelude(parsed.data.v.dwt);
    // F6 FX: non-USD inputs convert with a dated, sourced rate (never assumed)
    const ccy = parsed.data.fx_ccy ?? "USD";
    const fx = ccy !== "USD" ? await fetchFxRate(ccy, "USD") : undefined;
    const result = estimate(parsed.data, { insurance, fx });
    return NextResponse.json(result);
  } catch (e) {
    if (e instanceof VoyageRouteError || e instanceof RoutingError || e instanceof FxError) {
      // spec §5.5: a leg we cannot price is a loud, typed failure — never a guess
      return NextResponse.json({ error: e.message, type: e.name }, { status: 422 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
