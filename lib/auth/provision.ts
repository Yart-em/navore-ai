import type { SupabaseClient } from "@supabase/supabase-js";
import { cleanDeskName, deskNameFromEmail } from "@/lib/auth/password";

/**
 * Give a newly signed-up user their own tenant and desk.
 *
 * This is the most dangerous function in the sign-up feature, because it runs
 * with the service-role key and its whole job is to decide WHICH tenant a user
 * belongs to. Everything below is about narrowing that decision to one answer.
 *
 * ── The invariant ────────────────────────────────────────────────────────
 *
 * A user provisioned here gets a BRAND NEW tenant, always. It never joins an
 * existing one. That has to be a property of the code rather than of the
 * caller, because "join the tenant matching my email domain" is the obvious
 * next feature and it is also a cross-tenant escalation: anyone who can receive
 * mail at `@oldendorff.com` would land inside Oldendorff's desk, reading their
 * fixtures. Joining an existing tenant must be an INVITE — issued by someone
 * already inside it — and this function is not that path.
 *
 * ── Idempotency ──────────────────────────────────────────────────────────
 *
 * Called on every sign-in where the token has no tenant claim, so it must be
 * safe to call repeatedly and concurrently. Two tabs finishing sign-up at once
 * must not produce two tenants for one person, which would silently split their
 * data in half. `users.id` is the primary key and IS `auth.users.id`, so the
 * database decides the race: whoever inserts second gets 23505 and re-reads the
 * winner's row rather than creating anything.
 *
 * ── What it trusts ───────────────────────────────────────────────────────
 *
 * `userId` and `email` come from a VERIFIED token at the call site, never from
 * a request body. The route enforces that; this function documents the
 * requirement because it cannot check it.
 */

export type ProvisionResult =
  | { status: "created"; tenantId: string; deskId: string }
  | { status: "existing"; tenantId: string; deskId: string | null }
  | { status: "error"; error: string };

/** Postgres unique-violation. The signal that a concurrent call won the race. */
const UNIQUE_VIOLATION = "23505";

export async function provisionTenantForUser(
  db: SupabaseClient,
  userId: string,
  email: string | null,
  deskNameRaw?: unknown,
): Promise<ProvisionResult> {
  /*
   * ALREADY PROVISIONED? Read first, and treat a read failure as fatal.
   *
   * A discarded error here would be the worst bug available in this file: the
   * lookup fails transiently, we conclude "no row", and mint a SECOND tenant
   * for a user who already has one — orphaning every fixture, thread and
   * message in the first. `lib/ingest/store.ts` shipped exactly this shape of
   * bug (a tenant lookup whose error was dropped) and it is worth naming twice.
   */
  const existing = await db.from("users").select("tenant_id, desk_id").eq("id", userId).maybeSingle();
  if (existing.error) return { status: "error", error: `lookup failed: ${existing.error.message}` };
  if (existing.data) {
    return { status: "existing", tenantId: existing.data.tenant_id as string, deskId: (existing.data.desk_id as string | null) ?? null };
  }

  const deskName = cleanDeskName(deskNameRaw) ?? deskNameFromEmail(email);

  /*
   * Create tenant → desk → user, in that order, because each references the
   * previous. There is no transaction across PostgREST calls, so a failure
   * part-way leaves an orphan tenant or desk. That is deliberately tolerated:
   * an unreferenced tenant row is inert (nothing reads it, RLS keys off the
   * user's claim), whereas the alternative — writing the `users` row first —
   * would point a live user at a tenant that does not exist.
   *
   * Orphans are cheap to sweep later; a broken user row is an outage for that
   * person.
   */
  const tenant = await db.from("tenants").insert({ name: deskName }).select("id").maybeSingle();
  if (tenant.error || !tenant.data) {
    return { status: "error", error: `tenant insert failed: ${tenant.error?.message ?? "no row returned"}` };
  }
  const tenantId = tenant.data.id as string;

  const desk = await db.from("desks").insert({ tenant_id: tenantId, name: deskName }).select("id").maybeSingle();
  if (desk.error || !desk.data) {
    return { status: "error", error: `desk insert failed: ${desk.error?.message ?? "no row returned"}` };
  }
  const deskId = desk.data.id as string;

  /*
   * `owner`, because they created the desk. The role column already carries
   * owner | member | analyst and the admin screens read it.
   */
  const user = await db.from("users").insert({ id: userId, tenant_id: tenantId, desk_id: deskId, role: "owner" });
  if (user.error) {
    if (user.error.code === UNIQUE_VIOLATION) {
      /*
       * A concurrent call won. Re-read and return THEIR tenant — never ours,
       * and never both. The tenant and desk we just created are orphaned by
       * this branch, which is the cheap half of the trade described above.
       */
      const raced = await db.from("users").select("tenant_id, desk_id").eq("id", userId).maybeSingle();
      if (raced.error || !raced.data) {
        return { status: "error", error: `lost the provisioning race and could not re-read: ${raced.error?.message ?? "no row"}` };
      }
      return { status: "existing", tenantId: raced.data.tenant_id as string, deskId: (raced.data.desk_id as string | null) ?? null };
    }
    return { status: "error", error: `user insert failed: ${user.error.message}` };
  }

  return { status: "created", tenantId, deskId };
}

/**
 * Resolve the caller's identity from a bearer token, or refuse.
 *
 * Extracted so the route cannot hold the user id in a MUTABLE variable. An
 * audit defeated the previous arrangement by inserting
 *
 *     const forged = (body as {user_id?: string})?.user_id;
 *     if (forged) userId = forged;
 *
 * between the verification and the call — turning the route into a
 * cross-tenant write primitive while every test stayed green, because the test
 * inspected the SOURCE TEXT of the call site and that text was untouched.
 *
 * The identity is `const` inside a discriminated union now, so that edit does
 * not compile. Which is the point: this is the one property in the feature that
 * must not depend on a reviewer noticing.
 */
export type VerifiedCaller =
  | { ok: true; userId: string; email: string | null }
  | { ok: false; status: 401 | 503; error: string };

export async function verifyAccessToken(
  authClient: { auth: { getUser: (t: string) => Promise<{ data: { user: { id: string; email?: string | null } | null } | null; error: unknown }> } },
  token: string,
  retryable: (e: { name?: string; status?: unknown } | null | undefined) => boolean,
): Promise<VerifiedCaller> {
  try {
    const { data, error } = await authClient.auth.getUser(token);
    if (error) {
      // An auth OUTAGE is a 503, never a 401 — read-auth.ts states the rule:
      // telling a client its token is bad during our downtime makes every
      // client sign its user out in response to our outage.
      if (retryable(error as { name?: string; status?: unknown })) return { ok: false, status: 503, error: "auth service unavailable — retry" };
      return { ok: false, status: 401, error: "invalid or expired token" };
    }
    const user = data?.user;
    if (!user?.id) return { ok: false, status: 401, error: "invalid or expired token" };
    return { ok: true, userId: user.id, email: user.email ?? null };
  } catch {
    return { ok: false, status: 503, error: "auth service unreachable — retry" };
  }
}
