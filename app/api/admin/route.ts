import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { assignableRoles, canManageRoster, isRole, type Role } from "@/lib/admin/roles";

export const runtime = "nodejs";
export const maxDuration = 30;

type AuthDb = Awaited<ReturnType<typeof authenticateRead>> extends infer T ? (T extends { ok: true; db: infer D } ? D : never) : never;

async function actorRole(db: AuthDb, userId: string | null): Promise<{ role: Role; desk_id: string | null } | null> {
  if (!userId) return null;
  const { data } = await db.from("users").select("role, desk_id").eq("id", userId).maybeSingle();
  return (data as { role: Role; desk_id: string | null } | null) ?? null;
}

/**
 * /api/admin — desk & user management (SOW F13). Roster changes are
 * owner-only, validated server-side; the actor's own role comes from the
 * users table, never from a claim they could write.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const { data: users, error } = await auth.db.from("users").select("id, desk_id, role, created_at");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const { data: desks } = await auth.db.from("desks").select("id, name, created_at");
  return NextResponse.json({ users: users ?? [], desks: desks ?? [] });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const Body = z.discriminatedUnion("action", [
    z.object({ action: z.literal("create_desk"), name: z.string().min(1) }),
    z.object({ action: z.literal("invite"), email: z.string().email(), role: z.string(), desk_id: z.string().uuid().optional() }),
    z.object({ action: z.literal("set_role"), user_id: z.string().uuid(), role: z.string(), desk_id: z.string().uuid().nullable().optional() }),
  ]);
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid input" }, { status: 400 });
  const b = parsed.data;

  // the actor's own role — from the users table, never from a writable claim
  const { data: authUser } = await auth.db.auth.getUser();
  const actor = await actorRole(auth.db as never, authUser.user?.id ?? null);
  if (!actor || !canManageRoster(actor as never)) {
    return NextResponse.json({ error: "owner role required for roster changes" }, { status: 403 });
  }

  const db = supabaseAdmin();
  try {
    if (b.action === "create_desk") {
      const { data, error } = await db.from("desks").insert({ tenant_id: auth.tenantId, name: b.name }).select("id, name").single();
      if (error) throw new Error(error.message);
      await appendAuditLog(db, "admin:create_desk", { tenant_id: auth.tenantId, desk: data });
      return NextResponse.json({ status: "ok", desk: data });
    }

    if (b.action === "invite") {
      if (!isRole(b.role) || !assignableRoles(actor as never).includes(b.role)) {
        return NextResponse.json({ error: `role must be one of ${assignableRoles(actor as never).join("|")}` }, { status: 400 });
      }
      const { data: invited, error: invErr } = await db.auth.admin.inviteUserByEmail(b.email, {
        data: { tenant_id: auth.tenantId },
      });
      if (invErr) throw new Error(invErr.message);
      const userId = invited.user?.id;
      if (!userId) throw new Error("invite returned no user id");
      const { error: upErr } = await db.from("users").insert({
        id: userId,
        tenant_id: auth.tenantId,
        desk_id: b.desk_id ?? null,
        role: b.role,
      });
      if (upErr) throw new Error(upErr.message);
      await appendAuditLog(db, "admin:invite", { tenant_id: auth.tenantId, email: b.email, role: b.role, desk_id: b.desk_id });
      return NextResponse.json({ status: "ok", user_id: userId });
    }

    // set_role
    if (!isRole(b.role)) return NextResponse.json({ error: "invalid role" }, { status: 400 });
    const { error } = await db.from("users").update({ role: b.role, ...(b.desk_id !== undefined ? { desk_id: b.desk_id } : {}) }).eq("id", b.user_id).eq("tenant_id", auth.tenantId);
    if (error) throw new Error(error.message);
    await appendAuditLog(db, "admin:set_role", { tenant_id: auth.tenantId, user_id: b.user_id, role: b.role, desk_id: b.desk_id });
    return NextResponse.json({ status: "ok" });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
