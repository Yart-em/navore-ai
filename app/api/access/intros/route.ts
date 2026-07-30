import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

/**
 * /api/access/intros — the brokered introduction (X32.3).
 *
 *   POST { access_route_id }  — request an introduction. The holder's
 *     identity is resolved service-side (vessel_contacts is the only place
 *     tenant↔vessel access is mapped) and stored in the service-role side
 *     table; the requester can never query it back.
 *   GET  — two views, one endpoint: `?as=requester` (default, RLS reads your
 *     own requests) or `?as=holder` (service role: requests addressed to your
 *     desk — the consent queue).
 *
 * Consent is explicit and DECLINING IS SILENT: a refusal closes as
 * `closed_unavailable` — the requester can never tell a decline from a
 * desk that never looked.
 */

const RequestBody = z.object({ access_route_id: z.string().uuid() });

export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const parsed = RequestBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "access_route_id (uuid) required" }, { status: 400 });

  const db = supabaseAdmin();
  // the route must exist and be RELEASED (RLS gates the requester's read;
  // this is the service-side re-check — never trust the id alone)
  const { data: route, error: rErr } = await db
    .from("access_routes")
    .select("id, imo, access_kind, release_at")
    .eq("id", parsed.data.access_route_id)
    .maybeSingle();
  if (rErr) return NextResponse.json({ error: rErr.message }, { status: 500 });
  if (!route) return NextResponse.json({ error: "no such access route" }, { status: 404 });
  if (Date.parse(route.release_at as string) > Date.now()) {
    return NextResponse.json({ error: "the route is still embargoed" }, { status: 409 });
  }

  // the holder: the tenant whose vessel_contacts proves this access — the
  // ONLY tenant↔vessel mapping in the system
  const { data: holder, error: hErr } = await db
    .from("vessel_contacts")
    .select("tenant_id")
    .eq("imo", route.imo)
    .eq("access_kind", route.access_kind)
    .order("last_seen_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (hErr) return NextResponse.json({ error: hErr.message }, { status: 500 });
  if (!holder) return NextResponse.json({ error: "the route no longer has a holder" }, { status: 410 });
  if (holder.tenant_id === auth.tenantId) {
    return NextResponse.json({ error: "your own network holds this route — it is already yours" }, { status: 409 });
  }

  // one pending request per (route, requester) — repeat requests merge
  const { data: pending } = await db
    .from("access_intro_requests")
    .select("id")
    .eq("access_route_id", route.id)
    .eq("requester_tenant_id", auth.tenantId)
    .eq("state", "pending")
    .maybeSingle();
  if (pending) return NextResponse.json({ status: "ok", intro_id: pending.id, note: "already pending — one ask per route" });

  const { data: intro, error: iErr } = await db
    .from("access_intro_requests")
    .insert({ access_route_id: route.id, requester_tenant_id: auth.tenantId, state: "pending" })
    .select("id")
    .single();
  if (iErr) return NextResponse.json({ error: iErr.message }, { status: 500 });

  const { error: sErr } = await db
    .from("access_intro_holders")
    .insert({ intro_id: intro.id, holder_tenant_id: holder.tenant_id });
  if (sErr) return NextResponse.json({ error: `holder link failed: ${sErr.message}` }, { status: 500 });

  return NextResponse.json({
    status: "ok",
    intro_id: intro.id,
    note: "the holding desk is asked before any identity is revealed — a decline closes silently, you will see closed_unavailable, never who said no",
  });
}

export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const as = req.nextUrl.searchParams.get("as") ?? "requester";

  if (as === "holder") {
    // the consent queue: requests addressed to THIS desk (service role —
    // the side table has no tenant read path by design)
    const db = supabaseAdmin();
    const { data, error } = await db
      .from("access_intro_holders")
      .select("intro_id, access_intro_requests(id, access_route_id, state, created_at, decided_at)")
      .eq("holder_tenant_id", auth.tenantId)
      .order("intro_id", { ascending: false })
      .limit(100);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({
      as: "holder",
      intros: (data ?? [])
        .map((r) => r.access_intro_requests as unknown as Record<string, unknown>)
        .filter((r) => r && typeof r === "object" && "id" in r),
    });
  }

  // requester view — RLS reads your own requests; a closed_unavailable is
  // all a decline ever looks like
  const { data, error } = await auth.db
    .from("access_intro_requests")
    .select("id, access_route_id, state, revealed, created_at, decided_at")
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ as: "requester", intros: data ?? [] });
}
