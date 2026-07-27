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
/**
 * Resolve the humans behind `enabled_by`.
 *
 * `users` carries no email — the address lives in `auth.users`, reachable only
 * through the service role. Without this the admin card prints "owner ·
 * 3f2a1b9c", which nobody can resolve six months later without a database
 * connection. That is the same failure as an unrecorded reason: the trail
 * exists but cannot be read by the person it exists for.
 *
 * Bounded on purpose — one lookup per desk that has the layer ON, which is a
 * handful per firm. `listUsers()` would page over every tenant on the platform
 * to find them.
 */
async function resolveEnablers(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const db = supabaseAdmin();
  await Promise.all([...new Set(ids)].map(async (id) => {
    try {
      const { data } = await db.auth.admin.getUserById(id);
      if (data.user?.email) out.set(id, data.user.email);
    } catch { /* an unresolvable actor is shown as the raw id, never as blank */ }
  }));
  return out;
}

export async function GET(req: NextRequest) {
  const auth = await authenticateRead(req.headers.get("authorization"));
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const { data: users, error } = await auth.db.from("users").select("id, desk_id, role, created_at");
  if (error) {
    console.error(`[admin:GET] tenant=${auth.tenantId}`, error);
    return NextResponse.json({ error: "the roster could not be loaded" }, { status: 500 });
  }
  const { data: desks, error: dErr } = await auth.db.from("desks").select("id, name, created_at");
  if (dErr) {
    console.error(`[admin:GET] desks tenant=${auth.tenantId}`, dErr);
    return NextResponse.json({ error: "the desk list could not be loaded" }, { status: 500 });
  }
  // Layer-2 desk visibility (0027). Absent row = OFF; surfaced so the admin
  // screen shows the real state rather than assuming a default.
  const { data: visibility, error: vErr } = await auth.db
    .from("desk_visibility")
    .select("desk_id, sibling_layer, min_rows, enabled_by, enabled_reason, updated_at");
  // NOT `?? []`. An empty array here renders as "every desk is closed", stated
  // in the affirmative — and DeskVisibilityList's own docblock says an absent
  // row means "not visible to you", never "off". Reporting a boundary as shut
  // on a read that failed is the worst direction to be wrong in.
  if (vErr) {
    console.error(`[admin:GET] desk_visibility tenant=${auth.tenantId}`, vErr);
    return NextResponse.json({ error: "desk visibility could not be read" }, { status: 500 });
  }
  // Only for an owner: a member sees just their own desk's row (0031), and
  // enriching it would tell them which colleague opened their desk without
  // adding anything they can act on.
  const actor = await actorRole(auth.db as never, (await auth.db.auth.getUser()).data.user?.id ?? null);
  const enablers = actor?.role === "owner"
    ? await resolveEnablers((visibility ?? []).map((v) => v.enabled_by).filter((x): x is string => Boolean(x)))
    : new Map<string, string>();

  return NextResponse.json({
    users: users ?? [],
    desks: desks ?? [],
    desk_visibility: (visibility ?? []).map((v) => ({
      ...v,
      enabled_by_email: v.enabled_by ? enablers.get(v.enabled_by) ?? null : null,
    })),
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
      //
      // TRIMMED BEFORE the length check, not after: eight spaces satisfied
      // `.min(8)`, stored as a truthy whitespace string, and rendered on the
      // admin card as "Reason given:" followed by nothing — never falling back
      // to "none recorded". 0030's constraint uses btrim(), so the same input
      // would later become a 500 carrying a constraint name. Capped because the
      // value is returned to every member on every GET and copied into the
      // audit log's jsonb.
      reason: z.string().transform((v) => v.trim()).pipe(z.string().min(8).max(2000)).optional(),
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

  /**
   * Any `desk_id` a caller supplies must be one of THEIR OWN desks.
   *
   * `desks` is global and FK validation bypasses RLS, so `.eq("tenant_id", …)`
   * on the target row scopes which row is written but never the desk VALUE
   * written into it. This is the 0011 `watch_prefs` bug class, and it is not
   * cosmetic here: `desk_sees_siblings(p_desk_id)` (0027) has no tenant
   * predicate, so a users row pointing at a foreign desk would ask another
   * firm's gate whether this reader may see sibling data.
   *
   * Looked up through `auth.db` (the RLS-scoped client) — a foreign desk simply
   * is not visible, so it comes back null.
   */
  const rlsDb = auth.db;   // hoisted: TS drops the `auth.ok` narrowing inside a closure
  async function ownDesk(deskId: string | null | undefined): Promise<boolean> {
    if (deskId == null) return true;               // unassigned is always legal
    const { data, error } = await rlsDb.from("desks").select("id").eq("id", deskId).maybeSingle();
    if (error) throw new Error(error.message);
    return Boolean(data);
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
      if (!(await ownDesk(b.desk_id))) {
        return NextResponse.json({ error: "desk not found in your tenant" }, { status: 403 });
      }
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
      if (!(await ownDesk(b.desk_id))) {
        return NextResponse.json({ error: "desk not found in your tenant" }, { status: 403 });
      }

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
      // `.select()` so the audit records the EFFECTIVE state, not the request.
      // An upsert only touches the keys it is given, so a desk enabled at
      // min_rows 50, disabled, then re-enabled through the UI (which never
      // sends min_rows) keeps 50 — and logging `b.min_rows ?? null` would put
      // three `null`s in the trail while 50 was enforced throughout. The floor
      // in force at a past moment is the one thing this trail exists to answer.
      const { data: saved, error } = await db
        .from("desk_visibility").upsert(row, { onConflict: "desk_id" })
        .select("desk_id, sibling_layer, min_rows, enabled_by, enabled_reason").single();
      if (error) throw new Error(error.message);
      /**
       * The write is already committed. If ONLY the audit append fails, a 500
       * would tell the operator the change did not happen when it did — and the
       * UI's "Could not save" invites a retry with a different reason, leaving
       * two accounts of one decision. Report the truth instead: it saved, and
       * the trail is incomplete. That is a fact an owner needs, not a 500.
       */
      let audited = true;
      try {
        await appendAuditLog(db, "admin:set_desk_visibility", {
          tenant_id: auth.tenantId, effective: saved, actor: authUser.user?.id ?? null,
        });
      } catch (auditErr) {
        audited = false;
        console.error(`[admin:set_desk_visibility] AUDIT APPEND FAILED tenant=${auth.tenantId} desk=${b.desk_id}`, auditErr);
      }
      return NextResponse.json({
        status: "ok", desk_id: b.desk_id, sibling_layer: b.sibling_layer, audited,
      });
    }

    // set_role
    if (!isRole(b.role)) return NextResponse.json({ error: "invalid role" }, { status: 400 });
    if (!(await ownDesk(b.desk_id))) {
      return NextResponse.json({ error: "desk not found in your tenant" }, { status: 403 });
    }
    const { error } = await db.from("users").update({ role: b.role, ...(b.desk_id !== undefined ? { desk_id: b.desk_id } : {}) }).eq("id", b.user_id).eq("tenant_id", auth.tenantId);
    if (error) throw new Error(error.message);
    await appendAuditLog(db, "admin:set_role", { tenant_id: auth.tenantId, user_id: b.user_id, role: b.role, desk_id: b.desk_id });
    return NextResponse.json({ status: "ok" });
  } catch (e) {
    /**
     * Upstream text never reaches the client.
     *
     * Two concrete leaks it was carrying: a Postgres constraint violation
     * published the table and constraint name, and GoTrue's reply to
     * `inviteUserByEmail` told the caller whether an address already has a
     * Navore account — a CROSS-TENANT existence oracle, since an owner of one
     * firm could probe a rival's brokers by email. The operator loses nothing:
     * the detail is in the server log, keyed to the same action.
     */
    console.error(`[admin:${b.action}] tenant=${auth.tenantId}`, e);
    return NextResponse.json(
      { error: "the change could not be saved — it has been logged for support" },
      { status: 500 },
    );
  }
}
