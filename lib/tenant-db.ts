import { createHmac } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * X52.3 — the worker turn paths' RLS-scoped client (the one live security
 * hole in the 2026-08-23 ground-truth audit).
 *
 * chat-turn and loop-run used to hand `supabaseAdmin()` (service_role —
 * BYPASSRLS) into capability handlers whose reads rely on RLS and on
 * security_invoker views (`open_tonnage_current` among them; the registry
 * documents the assumption: "Reads in this registry stay on the RLS-scoped
 * client"). The service role defeats both, so every worker-side turn read
 * the whole pool across tenants.
 *
 * The fix is the SAME shape as the desk's own read path (lib/read-auth.ts):
 * an anon-key client carrying a bearer whose claims make `current_tenant_id()`
 * (0001: `auth.jwt() ->> 'tenant_id'`) and `auth.role()` evaluate as the
 * turn's tenant. The tenant is known SERVER-SIDE at dispatch — the thread's
 * row (validated by prepareTurn before any capability runs) or the loop's
 * row — never a caller-supplied header.
 *
 * A desk token is minted by Supabase Auth and stamped by the 0066 custom
 * access token hook; the worker mints its own with the project JWT secret,
 * carrying the hook's exact claims. `role: "authenticated"` because read
 * policies key on it (0052/0061 `read_all … auth.role() = 'authenticated'`):
 * `service_role` would bypass RLS again, `anon` would see strictly less than
 * the desk. The turn's WRITES are unaffected — the control plane (markers,
 * outcome ledger, loop state) keeps the service client, which 0119 already
 * requires for the loop tables.
 *
 * Fail-closed, like every client in this codebase: a missing secret throws
 * and the failure is NAMED. It never "falls back" to the service role —
 * that fallback is the hole this module exists to close.
 */

/** One client lives inside one hop (300 s ceiling); 15 min is the chain's own
 *  deadline — generous headroom, never a long-lived credential. */
const TOKEN_TTL_S = 900;

const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

/**
 * The worker's PostgREST bearer — the 0066 hook's claims, minted server-side.
 * PostgREST verifies the HS256 signature with the project JWT secret and
 * assumes the `role` claim; `auth.jwt()` then returns `tenant_id` to every
 * RLS policy and security_invoker view in the request's path.
 */
export function mintTenantToken(tenantId: string, jwtSecret: string, nowMs: number = Date.now()): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
    // a malformed claim would make current_tenant_id() NULL — fail loud at
    // construction instead of serving a plausibly-empty board downstream
    throw new Error(`mintTenantToken: tenant_id must be a uuid, got ${JSON.stringify(tenantId)}`);
  }
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const iat = Math.floor(nowMs / 1000);
  const payload = b64url(JSON.stringify({
    iss: "supabase",
    role: "authenticated",
    tenant_id: tenantId,
    iat,
    exp: iat + TOKEN_TTL_S,
  }));
  const sig = createHmac("sha256", jwtSecret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

/**
 * A client scoped to ONE tenant: RLS and security_invoker views filter
 * exactly as they do for that desk's own reads. Constructed per invocation —
 * the token it carries is tenant-specific, so nothing here is cached across
 * tenants.
 */
export function tenantScopedDb(tenantId: string): SupabaseClient {
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const jwtSecret = process.env.SUPABASE_JWT_SECRET;
  if (!url || !anonKey || !jwtSecret) {
    throw new Error(
      "Supabase is not configured for tenant-scoped worker reads " +
      "(SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_JWT_SECRET) — refusing the " +
      "service-role fallback, which is the cross-tenant hole X52.3 closes",
    );
  }
  return createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${mintTenantToken(tenantId, jwtSecret)}` } },
  });
}
