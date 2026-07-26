import { NextRequest, NextResponse } from "next/server";
import { secretEquals } from "@/lib/secret-compare";
import { runVoyageEstimate, type VoyageInput } from "@/lib/engine/voyage";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * POST /api/engine/voyage — deterministic voyage estimator (SOW F6).
 * Secret-gated (same as other workers until auth is wired).
 * Body: VoyageInput — see lib/engine/voyage.ts. Example:
 *   { "load_port":"BRSSZ", "disch_port":"EGALY", "cargo_qty_mt":30000,
 *     "vessel_class":"supramax", "bunkering":"assume", "freight_rate_usd_mt":24.5 }
 */
export async function POST(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (secretEquals(req.headers.get("x-ingest-secret") ?? "", secret) === false) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const input = (await req.json().catch(() => null)) as VoyageInput | null;
  if (!input?.load_port || !input?.disch_port || !input?.cargo_qty_mt) {
    return NextResponse.json(
      { error: "load_port, disch_port, cargo_qty_mt are required" },
      { status: 400 },
    );
  }

  try {
    const result = await runVoyageEstimate(input);
    return NextResponse.json(result);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
