import { NextRequest, NextResponse } from "next/server";
import { authenticateRead } from "@/lib/read-auth";

export const runtime = "nodejs";

const TOPICS = new Set(["*", "risk_event", "port_congestion", "port_da", "port_restriction", "cell_move"]);

/** GET /api/data/updates/prefs — this tenant's watch preferences (RLS-scoped). */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { data, error } = await auth.db
    .from("watch_prefs")
    .select("desk_id, topic, muted, cooldown_hours, daily_cap, quiet_from, quiet_to, tz, updated_at");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ rows: data ?? [] });
}

/**
 * POST /api/data/updates/prefs — upsert one preference row (the one-tap mute):
 * { desk_id, topic, muted?, cooldown_hours?, daily_cap?, quiet_from?, quiet_to?, tz? }
 * tenant_id comes from the VERIFIED token, never the body; RLS `with check`
 * blocks any attempt to write another tenant's desk anyway.
 */
export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b || typeof b.desk_id !== "string" || typeof b.topic !== "string" || !TOPICS.has(b.topic)) {
    return NextResponse.json({ error: `desk_id and topic (one of ${[...TOPICS].join(", ")}) required` }, { status: 400 });
  }

  // The desk MUST belong to the caller's tenant. RLS `with check` also enforces
  // this, but checking here turns a would-be cross-tenant write into a clean
  // 403 instead of leaning on a policy violation surfacing as a 500 — and makes
  // the security boundary explicit at the edge. (A tenant muting another
  // tenant's desk was a real hole before the desks-subquery was added to 0011.)
  const { data: desk, error: deskErr } = await auth.db
    .from("desks").select("id").eq("id", b.desk_id).maybeSingle();
  if (deskErr) return NextResponse.json({ error: deskErr.message }, { status: 500 });
  if (!desk) return NextResponse.json({ error: "desk not found in your tenant" }, { status: 403 });

  const hour = (v: unknown): number | null =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23 ? v : null;

  const row = {
    tenant_id: auth.tenantId,
    desk_id: b.desk_id,
    topic: b.topic,
    muted: typeof b.muted === "boolean" ? b.muted : false,
    cooldown_hours: typeof b.cooldown_hours === "number" && b.cooldown_hours >= 0 && b.cooldown_hours <= 168 ? b.cooldown_hours : 6,
    daily_cap: typeof b.daily_cap === "number" && Number.isInteger(b.daily_cap) && b.daily_cap >= 0 && b.daily_cap <= 100 ? b.daily_cap : 10,
    quiet_from: hour(b.quiet_from),
    quiet_to: hour(b.quiet_to),
    tz: typeof b.tz === "string" && b.tz.length <= 64 ? b.tz : "UTC",
    updated_at: new Date().toISOString(),
  };

  const { error } = await auth.db.from("watch_prefs").upsert(row, { onConflict: "desk_id,topic" });
  if (error) {
    // RLS with-check violation → 403, not a 500 (belt-and-suspenders behind the
    // desk check above, for the race where a desk moves tenants mid-request).
    const status = error.code === "42501" || /row-level security/i.test(error.message) ? 403 : 500;
    return NextResponse.json({ error: error.message }, { status });
  }
  return NextResponse.json({ status: "ok", row });
}
