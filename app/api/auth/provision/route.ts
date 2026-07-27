import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { appendAuditLog } from "@/lib/audit";
import { bearerToken, isRetryableAuthError } from "@/lib/read-auth";
import { provisionTenantForUser, verifyAccessToken } from "@/lib/auth/provision";

export const runtime = "nodejs";

/**
 * POST /api/auth/provision — give the signed-in user a tenant and a desk.
 *
 * Called after sign-up, and again on any sign-in whose token carries no
 * `tenant_id` claim. It is the only way a tenant is created in this product.
 *
 * ── Why this cannot use authenticateRead ─────────────────────────────────
 *
 * `authenticateRead` REQUIRES a tenant_id claim and 403s without one — correct
 * everywhere else, and exactly wrong here: a user who has just signed up has no
 * claim yet, and getting them one is the entire point. So this verifies the
 * token itself and deliberately does NOT require the claim.
 *
 * ── Where identity comes from ────────────────────────────────────────────
 *
 * From `auth.getUser(token)`, which verifies signature and expiry against
 * Supabase — never from the request body. A route that took `{user_id}` on
 * trust would let any caller mint a tenant for, or attach themselves to,
 * anyone. The body carries exactly one thing, `desk_name`, which is a label.
 *
 * ── Why the password never reaches this server ───────────────────────────
 *
 * Sign-up happens in the browser against Supabase directly, and this route
 * runs afterwards with the resulting token. So the password never transits our
 * server, never lands in a Vercel request log, and cannot appear in an
 * exception trace. Doing the whole sign-up server-side would have been fewer
 * moving parts and strictly worse.
 */

export async function POST(req: NextRequest) {
  /*
   * The TOKEN first, then configuration.
   *
   * Both orders "work", but answering an unauthenticated stranger with
   * "not configured (SUPABASE_SERVICE_ROLE_KEY)" tells them which of our
   * secrets is missing. A caller with no token learns only that they need one.
   */
  const token = bearerToken(req.headers.get("authorization"));
  if (!token) {
    return NextResponse.json({ error: "Authorization: Bearer <supabase access token> required" }, { status: 401 });
  }

  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    return NextResponse.json({ error: "not configured (SUPABASE_URL / SUPABASE_ANON_KEY)" }, { status: 500 });
  }
  // supabaseAdmin() THROWS without this, which Next renders as an HTML 500 —
  // a JSON client gets an unparseable body instead of the message above.
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return NextResponse.json({ error: "not configured (SUPABASE_SERVICE_ROLE_KEY)" }, { status: 500 });
  }

  const auth = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });

  /*
   * The identity, as a CONST inside a discriminated union — see
   * verifyAccessToken for why it is not a mutable local any more.
   */
  const caller = await verifyAccessToken(auth, token, isRetryableAuthError);
  if (!caller.ok) return NextResponse.json({ error: caller.error }, { status: caller.status });

  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    /* no body is fine — desk_name is optional */
  }
  const deskName = (body as { desk_name?: unknown } | null)?.desk_name;

  const db = supabaseAdmin();
  const result = await provisionTenantForUser(db, caller.userId, caller.email, deskName);

  if (result.status === "error") {
    // The message names a table and a Postgres error; that belongs in our logs,
    // not in a response to a browser.
    console.error(`provision failed for ${caller.userId}: ${result.error}`);
    return NextResponse.json({ error: "could not create your desk — please retry" }, { status: 500 });
  }

  if (result.status === "created") {
    // Audited because it is a tenant coming into existence, and because the
    // count of these is the only place "how many desks exist" is observable.
    // Audit failure must not turn a successful provision into a 500 the client
    // retries — that retry would find the row and no-op, but the user would
    // have seen an error for something that worked.
    await appendAuditLog(db, "tenant.provisioned", {
      tenant_id: result.tenantId,
      desk_id: result.deskId,
      user_id: caller.userId,
    }).catch(() => {});
  }

  /*
   * `refresh_required` is the part that makes this actually work.
   *
   * The caller's CURRENT access token was minted before the users row existed,
   * so it still has no tenant_id claim — and RLS keys off that claim, meaning
   * the app would render completely empty right after a successful sign-up.
   * The client must force a token refresh so the Supabase access-token hook
   * re-runs and picks up the claim. Saying so in the response is clearer than
   * hoping every caller remembers.
   */
  return NextResponse.json({
    ok: true,
    status: result.status,
    tenant_id: result.tenantId,
    desk_id: result.deskId,
    refresh_required: true,
  });
}
