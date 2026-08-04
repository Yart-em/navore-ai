import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateRead } from "@/lib/read-auth";
import { queryVault } from "@/lib/market/vault-writer";
import type { Coords } from "@/lib/market/vault";

export const runtime = "nodejs";

const Body = z.object({
  load_basin: z.string().default("unspecified"),
  discharge_basin: z.string().default("unspecified"),
  segment: z.string().default("unspecified"),
  parcel_band: z.string().default("unspecified"),
  cargo: z.string().default("unspecified"),
  war_risk_regime: z.string().default("unspecified"),
  unit: z.string().min(1),
});

/**
 * POST /api/vault/query — X41.5: coordinate retrieval for the desk. The read
 * goes through auth.db — the tenant's RLS policy is the boundary, not a
 * service-role client with a manual filter (the house invariant: the
 * service-role client never serves user reads).
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }

  try {
    const hit = await queryVault(auth.db, auth.tenantId, parsed.data as Coords, new Date());
    return NextResponse.json(hit);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
