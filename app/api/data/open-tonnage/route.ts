import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

/**
 * GET /api/data/open-tonnage — read API for the UI session (cockpit board).
 *
 * Returns corroborated, decay-scored open tonnage with full honesty metadata:
 * current_score (decayed), n_logical_sources (post common-root dedup),
 * n_evidence (raw rows), last_seen_at. Never a bare number.
 *
 * AUTH TODO (pre-pilot-desk): tenant comes from the x-tenant-id header for
 * now, which is trivially spoofable — acceptable ONLY while there is no real
 * client data. Replace with Supabase Auth JWT → current_tenant_id() before
 * the first real tenant connects. Until then this route also requires the
 * ingest secret so it is not publicly enumerable.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.INGEST_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not configured" }, { status: 500 });
  if (req.headers.get("x-ingest-secret") !== secret) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const tenantId = req.headers.get("x-tenant-id");
  if (!tenantId) {
    return NextResponse.json({ error: "x-tenant-id header required (auth wiring pending)" }, { status: 400 });
  }

  const { data, error } = await supabaseAdmin()
    .from("open_tonnage_current")
    .select("*")
    .eq("tenant_id", tenantId)
    .order("current_score", { ascending: false });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({
    grain_note: "corroborated private-plane facets; n_logical_sources counts distinct roots after dedup",
    count: data?.length ?? 0,
    rows: data ?? [],
  });
}
