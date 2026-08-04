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
 * POST /api/vault/query — X41.5: coordinate retrieval for the desk (RLS reads
 * the tenant's own vault). Exact-coordinate rows by tier and freshness; on a
 * miss, the nearest row WITH the coordinate deltas named — never a
 * substituted number. A derived_estimate row carries its method and inputs.
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid input", issues: parsed.error.issues.slice(0, 8) }, { status: 400 });
  }

  try {
    const { supabaseAdmin } = await import("@/lib/supabase-admin");
    const hit = await queryVault(supabaseAdmin(), auth.tenantId, parsed.data as Coords, new Date());
    return NextResponse.json(hit);
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
