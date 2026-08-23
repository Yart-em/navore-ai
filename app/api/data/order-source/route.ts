import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";
import { loadOrderSource } from "@/lib/orders/source";

export const runtime = "nodejs";
export const maxDuration = 30;

/**
 * GET /api/data/order-source?order_id=<uuid> — X53's click-through: the
 * WHOLE original text an order was decoded from, fetched ON DEMAND (the R2
 * read happens here, on click — never on the list path, X53.2).
 *
 * The chain: cargo_orders → producing evidence row(s) (source_message_id) →
 * messages → raw_ref in R2. A hand-entered order (register_order / desk chat)
 * says "desk_entered" and shows its free-text input instead.
 *
 * Scope: RLS holds the tenant; a `private` order of ANOTHER desk is a 404 —
 * absent, not redacted, and indistinguishable from a row that never existed.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const orderId = req.nextUrl.searchParams.get("order_id");
  if (!orderId || !/^[0-9a-fA-F-]{32,36}$/.test(orderId)) {
    return NextResponse.json({ error: "order_id (uuid) required" }, { status: 400 });
  }

  const { data: authUser } = await auth.db.auth.getUser();
  const userId = authUser.user?.id ?? null;
  if (!userId) return NextResponse.json({ error: "invalid or expired token" }, { status: 401 });

  const { data: me, error: meErr } = await auth.db
    .from("users").select("desk_id").eq("id", userId).maybeSingle();
  if (meErr) {
    console.error(`[order-source] tenant=${auth.tenantId} users read failed`, meErr);
    return NextResponse.json({ error: `could not read your profile: ${meErr.message}` }, { status: 500 });
  }
  const deskId = (me?.desk_id as string | null) ?? null;

  try {
    const r = await loadOrderSource(auth.db, { orderId, deskId });
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json(r.source);
  } catch (e) {
    console.error(`[order-source] tenant=${auth.tenantId} order=${orderId}`, e);
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
