import { NextRequest, NextResponse } from "next/server";
import { estimate } from "@/lib/engine/voyage-v2/compose";
import { EstimateInputSchema } from "@/lib/engine/voyage-v2/schema";
import { VoyageRouteError } from "@/lib/engine/voyage-v2/route";
import { RoutingError } from "@/lib/engine/routing";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * POST /api/engine/estimate — voyage-v2 deterministic estimator (SOW F6,
 * Voyage-Estimator-Spec). Secret-gated until auth is wired (same convention
 * as /api/engine/voyage). Body: EstimateInput (zod-validated at the boundary).
 * Response: the full estimate — modes F/E, intake, sweep, cash ledger,
 * resolved legs, engine_version + graph_version.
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
    const result = estimate(parsed.data);
    return NextResponse.json(result);
  } catch (e) {
    if (e instanceof VoyageRouteError || e instanceof RoutingError) {
      // spec §5.5: a leg we cannot price is a loud, typed failure — never a guess
      return NextResponse.json({ error: e.message, type: e.name }, { status: 422 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
