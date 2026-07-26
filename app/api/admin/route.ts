import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authenticateRead } from "@/lib/read-auth";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { assignableRoles, canManageRoster, isRole, type Role } from "@/lib/admin/roles";
import { HARD_MIN_ROWS } from "@/lib/desk/coarsen";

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
  // Layer-2 desk visibility (0027). Absent row = OFF; surfaced so the admin
  // screen shows the real state rather than assuming a default.
  const { data: visibility } = await auth.db
    .from("desk_visibility")
    .select("desk_id, sibling_layer, min_rows, enabled_by, enabled_reason, updated_at");
  return NextResponse.json({
    users: users ?? [],
    desks: desks ?? [],
    desk_visibility: visibility ?? [],
    visibility_note:
      "sibling_layer OFF unless explicitly enabled. When ON, this desk may see DE-IDENTIFIED " +
      "signals derived from other desks in the firm — coarsened, never quotable. Desks that are " +
      "contractually walled must stay OFF.",
  });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  const Body = z.discriminatedUnion("action", [
    z.object({ action: z.literal("create_desk"), name: z.string().min(1) }),
    z.object({ action: z.literal("invite"), email: z.string().email(), role: z.string(), desk_id: z.string().uuid().optional() }),
    z.object({ action: z.literal("set_role"), user_id: z.string().uuid(), role: z.string(), desk_id: z.string().uuid().nullable().optional() }),
    z.object({
      action: z.literal("set_desk_visibility"),
      desk_id: z.string().uuid(),
      sibling_layer: z.boolean(),
      // The floor beneath which a coarsened signal is withheld. The lower bound
      // is imported, not retyped: `coarsenSiblingRows` clamps up to the same
      // constant, so a config that the API accepted but the engine silently
      // raised would be a lie told to the admin screen.
      min_rows: z.number().int().min(HARD_MIN_ROWS).max(50).optional(),
      // Required to turn it ON. Enabling cross-desk visibility inside a firm is
      // a confidentiality decision, and a decision with no recorded reason is
      // indistinguishable later from an accident.
      reason: z.string().min(8).optional(),
    }),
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

    if (b.action === "set_desk_visibility") {
      // The desk must belong to the actor's tenant. `desks` is global and FK
      // validation bypasses RLS, so without this an owner could flip visibility
      // on another firm's desk — the same hole 0011 closed for watch_prefs.
      const { data: desk, error: deskErr } = await auth.db
        .from("desks").select("id").eq("id", b.desk_id).maybeSingle();
      if (deskErr) throw new Error(deskErr.message);
      if (!desk) return NextResponse.json({ error: "desk not found in your tenant" }, { status: 403 });

      if (b.sibling_layer && !b.reason) {
        return NextResponse.json(
          { error: "reason is required to enable the sibling layer — it is a confidentiality decision and must be attributable" },
          { status: 400 },
        );
      }

      const row = {
        tenant_id: auth.tenantId,
        desk_id: b.desk_id,
        sibling_layer: b.sibling_layer,
        ...(b.min_rows !== undefined ? { min_rows: b.min_rows } : {}),
        enabled_by: b.sibling_layer ? (authUser.user?.id ?? null) : null,
        enabled_reason: b.sibling_layer ? (b.reason ?? null) : null,
        updated_at: new Date().toISOString(),
      };
      const { error } = await db.from("desk_visibility").upsert(row, { onConflict: "desk_id" });
      if (error) throw new Error(error.message);
      await appendAuditLog(db, "admin:set_desk_visibility", {
        tenant_id: auth.tenantId, desk_id: b.desk_id,
        sibling_layer: b.sibling_layer, min_rows: b.min_rows ?? null,
        reason: b.sibling_layer ? b.reason : null,
        actor: authUser.user?.id ?? null,
      });
      return NextResponse.json({ status: "ok", desk_id: b.desk_id, sibling_layer: b.sibling_layer });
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
