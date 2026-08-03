import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

/**
 * POST /api/access/intros/[id]/decide — the holding desk's consent (X32.3).
 * Only the holder (the side table's tenant) may decide. Accept reveals the
 * MINIMAL intro — the contact's name and one channel — written by service
 * role onto the row. Decline closes as closed_unavailable: the requester
 * can never tell it apart from a desk that never looked.
 */

const Body = z.object({ accept: z.boolean() });

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "intro id must be a uuid" }, { status: 400 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "{accept: boolean} required" }, { status: 400 });

  const db = supabaseAdmin();
  const { data: holderLink, error: hErr } = await db
    .from("access_intro_holders")
    .select("holder_tenant_id")
    .eq("intro_id", id)
    .maybeSingle();
  if (hErr) return NextResponse.json({ error: hErr.message }, { status: 500 });
  if (!holderLink) return NextResponse.json({ error: "no such introduction" }, { status: 404 });
  if (holderLink.holder_tenant_id !== auth.tenantId) {
    // the answer must not distinguish "not yours" from "does not exist"
    return NextResponse.json({ error: "no such introduction" }, { status: 404 });
  }

  const { data: intro, error: iErr } = await db
    .from("access_intro_requests")
    .select("id, access_route_id, state")
    .eq("id", id)
    .maybeSingle();
  if (iErr) return NextResponse.json({ error: iErr.message }, { status: 500 });
  if (!intro) return NextResponse.json({ error: "no such introduction" }, { status: 404 });
  if (intro.state !== "pending") {
    return NextResponse.json({ error: `already ${intro.state} — consent is decided once` }, { status: 409 });
  }

  if (!parsed.data.accept) {
    const { error } = await db
      .from("access_intro_requests")
      .update({ state: "closed_unavailable", decided_at: new Date().toISOString() })
      .eq("id", id)
      .eq("state", "pending");
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ status: "ok", state: "closed_unavailable", note: "the requester sees a closed route — never who declined" });
  }

  // accept: the MINIMAL reveal — who to call, on ONE channel, from the
  // holder's graph row FOR THIS ROUTE'S KIND (bounty #6: an unfiltered
  // newest-row pick could hand out a registry_only contact — someone who
  // merely named the vessel in a cargo order, which X32.4 says is never
  // access — while the desk consented to the route's actual shape)
  const { data: route } = await db
    .from("access_routes")
    .select("imo, access_kind")
    .eq("id", intro.access_route_id)
    .maybeSingle();
  const { data: link } = route
    ? await db
        .from("vessel_contacts")
        .select("contact_id")
        .eq("tenant_id", auth.tenantId)
        .eq("imo", route.imo)
        .eq("access_kind", route.access_kind)
        .not("contact_id", "is", null)
        .gt("sign", 0) // X39.2: a denying contact must never be the revealed one (bounty)
        .order("last_seen_at", { ascending: false })
        .limit(1)
        .maybeSingle()
    : { data: null };
  let revealed: Record<string, unknown> = { note: "the route opened — the holding desk will reach out first" };
  if (link?.contact_id) {
    const { data: contact } = await db
      .from("contacts")
      .select("name, channel_ids")
      .eq("id", link.contact_id)
      .maybeSingle();
    if (contact) {
      const ids = (contact.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[] };
      const email = (ids.email ?? [])[0];
      const wa = (ids.wa ?? [])[0];
      revealed = {
        contact_name: contact.name ?? null,
        // ONE channel — email first (the documented preference), wa otherwise
        ...(email
          ? { email: typeof email === "string" ? email : email.v }
          : wa
            ? { whatsapp: typeof wa === "string" ? wa : wa.v }
            : {}),
      };
    }
  }

  const { error } = await db
    .from("access_intro_requests")
    .update({ state: "accepted", revealed, decided_at: new Date().toISOString() })
    .eq("id", id)
    .eq("state", "pending");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ status: "ok", state: "accepted", note: "the introduction is revealed to the requester only" });
}
