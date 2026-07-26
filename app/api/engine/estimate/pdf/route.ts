import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { estimate } from "@/lib/engine/voyage-v2/compose";
import { EstimateInputSchema } from "@/lib/engine/voyage-v2/schema";
import { buildEstimatePdf } from "@/lib/pdf/estimate-pdf";
import { VoyageRouteError } from "@/lib/engine/voyage-v2/route";
import { RoutingError } from "@/lib/engine/routing";
import { fetchInsurancePrelude } from "@/lib/engine/voyage-v2/ap-table";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * POST /api/engine/estimate/pdf — the branded one-page estimate artifact
 * (SOW F12 client-facing artifacts). Same zod-gated input as
 * /api/engine/estimate; returns application/pdf. Provenance summary rides in
 * the footer so honesty survives the forward. War risk is priced from the
 * same insurance prelude as the JSON route — the PDF can never diverge from
 * the estimate it claims to reproduce (bounty-round finding).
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
    return NextResponse.json({ error: "invalid EstimateInput", issues: parsed.error.issues.slice(0, 10) }, { status: 400 });
  }

  try {
    const insurance = await fetchInsurancePrelude(parsed.data.v.dwt);
    const out = estimate(parsed.data, { insurance });
    const pdf = buildEstimatePdf(out);
    return new NextResponse(Buffer.from(pdf), {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": `inline; filename="navore-estimate-${Date.now()}.pdf"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    if (e instanceof VoyageRouteError || e instanceof RoutingError) {
      return NextResponse.json({ error: e.message, type: e.name }, { status: 422 });
    }
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
