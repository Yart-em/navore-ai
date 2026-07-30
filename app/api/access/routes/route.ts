import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";

export const runtime = "nodejs";

/**
 * GET /api/access/routes?imo= — the second desk's view of the access ledger
 * (X32.2/X32.5, X34.5): "a route exists, its access_kind, and its age."
 * The RLS policy releases only embargoed rows; the response carries NO
 * contributor hash and NO names — the requesting desk sees that a route
 * exists and its shape, never whose.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const imoRaw = req.nextUrl.searchParams.get("imo");
  const imo = imoRaw ? Number(imoRaw) : NaN;
  if (!Number.isInteger(imo) || imo <= 0) {
    return NextResponse.json({ error: "imo required (positive integer)" }, { status: 400 });
  }

  const { data, error } = await auth.db
    .from("access_routes")
    .select("id, imo, access_kind, heard_at, last_seen_at")
    .eq("imo", imo)
    .order("last_seen_at", { ascending: false })
    .limit(20);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const now = Date.now();
  return NextResponse.json({
    imo,
    routes: (data ?? []).map((r) => ({
      id: r.id,
      access_kind: r.access_kind,
      heard_at: r.heard_at,
      last_seen_at: r.last_seen_at,
      age_days: Math.max(0, Math.floor((now - Date.parse(r.last_seen_at as string)) / 86_400_000)), // X32.5: published WITH its age
    })),
    honesty: "a route says someone in the network can reach this vessel and in what shape — never who. registry_only is never here: an owner name without a reachable contact is not access (X32.4). Request an introduction to open it; a declined route closes silently.",
  });
}
