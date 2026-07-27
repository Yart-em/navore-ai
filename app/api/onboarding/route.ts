import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { SEATS } from "@/lib/ui/seats";

export const runtime = "nodejs";
export const maxDuration = 15;

/**
 * /api/onboarding — the seat question, and whether it has been answered.
 *
 * A user writes their OWN seats and nothing else. That is unusual in this
 * codebase, where almost every write is service-role, and the reason is worth
 * stating: a broker who picked the wrong seat during signup must be able to fix
 * it in ten seconds without finding an owner. The safety of allowing that rests
 * entirely on seats granting nothing — no RLS policy reads the column (0047),
 * so the worst a wrong value can do is show the user the wrong side of their
 * own numbers.
 *
 * The write still goes through the service role rather than PostgREST, for the
 * same reason `/api/admin` does: it is the only way to keep `users` DML revoked
 * from `authenticated` (0026), which is what stops a tenant PATCHing its own
 * `role` to owner. One self-service field is not worth reopening that.
 */

const Body = z.object({
  // `.min(0)` deliberately: "I do not want to say" is a real answer, and
  // recording it is what distinguishes a skip from a never-asked.
  seats: z.array(z.enum(SEATS)).max(SEATS.length),
});

export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const { data: authUser } = await auth.db.auth.getUser();
  const userId = authUser.user?.id ?? null;
  if (!userId) return NextResponse.json({ error: "invalid or expired token" }, { status: 401 });

  const { data, error } = await auth.db
    .from("users").select("seats, onboarded_at, desk_id, role").eq("id", userId).maybeSingle();
  if (error) {
    console.error(`[onboarding:GET] tenant=${auth.tenantId}`, error);
    return NextResponse.json({ error: "could not read your profile" }, { status: 500 });
  }

  // The connect half of the gate, from the ONE predicate 0044's RLS enforces —
  // so the checklist and the database cannot tell the user different things.
  const access = await auth.marketAccess();

  return NextResponse.json({
    // `null` means the roster has no row for this user, which is a different
    // problem from "not onboarded" and must not be reported as one.
    known: Boolean(data),
    // Returned so the client can scope a local "asked and declined" record per
    // user. It is the caller's OWN id, taken from their own verified token —
    // this discloses nothing they did not send us.
    user_id: userId,
    seats: data?.seats ?? [],
    onboarded_at: data?.onboarded_at ?? null,
    desk_id: data?.desk_id ?? null,
    market_access: access,
  });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: `seats must be a subset of ${SEATS.join(", ")}` },
      { status: 400 },
    );
  }

  const { data: authUser } = await auth.db.auth.getUser();
  const userId = authUser.user?.id ?? null;
  if (!userId) return NextResponse.json({ error: "invalid or expired token" }, { status: 401 });

  // De-duplicated before storage. The DB check is a subset test, which a
  // repeated value passes — and ["owner","owner"] would then render two chips.
  const seats = [...new Set(parsed.data.seats)];

  const db = supabaseAdmin();
  // Scoped by BOTH id and tenant_id. `id` alone is sufficient today because it
  // is the primary key, but the tenant predicate costs nothing and means this
  // route can never be the one that writes across a tenant boundary if the
  // key model ever changes.
  const { data: written, error } = await db
    .from("users")
    .update({ seats, onboarded_at: new Date().toISOString() })
    .eq("id", userId)
    .eq("tenant_id", auth.tenantId)
    .select("id, seats, onboarded_at");
  if (error) {
    console.error(`[onboarding:POST] tenant=${auth.tenantId}`, error);
    return NextResponse.json({ error: "your selection could not be saved" }, { status: 500 });
  }
  if (!written || written.length === 0) {
    // A signed-in user with no roster row. Saying "saved" here would be a lie
    // the next screen immediately contradicts.
    return NextResponse.json(
      { error: "your user record is not in this firm's roster — ask an owner to re-invite you" },
      { status: 404 },
    );
  }

  return NextResponse.json({ status: "ok", seats: written[0].seats, onboarded_at: written[0].onboarded_at });
}
