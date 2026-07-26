import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";

export const runtime = "nodejs";

/**
 * GET /api/data/open-tonnage — read API for the UI session (cockpit board).
 *
 * Returns corroborated, decay-scored open tonnage with full honesty metadata:
 * current_score (decayed), n_logical_sources (post common-root dedup),
 * n_evidence (raw rows), last_seen_at. Never a bare number.
 *
 * Auth (SOW §6, replaces the spoofable x-tenant-id header): Supabase JWT →
 * RLS-scoped anon client. Tenant scoping is enforced by the DATABASE
 * (`tenant_id = current_tenant_id()` on evidence_facets, and
 * `open_tonnage_current` is security_invoker per 0009) — not by a query
 * filter this route could forget. The service-role client is not used here.
 */
const LIMIT = 500;

export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { data, error } = await auth.db
    .from("open_tonnage_current")
    .select("*")
    .order("current_score", { ascending: false })
    // Bounded: every row renders a correction button, so an unbounded board is
    // both a slow render and a very long keyboard journey. The count below says
    // when the view is truncated rather than quietly showing a subset.
    .limit(LIMIT);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({
    tenant_id: auth.tenantId,
    grain_note: "corroborated private-plane facets; n_logical_sources counts distinct roots after dedup",
    count: data?.length ?? 0,
    truncated: (data?.length ?? 0) >= LIMIT,
    limit: LIMIT,
    rows: data ?? [],
  });
}
