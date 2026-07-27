import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { marketAccess, type MarketAccess } from "@/lib/market/participation";

/**
 * Read-API auth (SOW §6 / HANDOFF §6.5): Supabase Auth JWT → RLS-scoped client.
 *
 * The old x-tenant-id header was trivially spoofable and its own comment said
 * to replace it before the first real tenant connects. The contract now:
 *
 *   - The caller presents `Authorization: Bearer <supabase access token>`.
 *   - The token is VERIFIED against Supabase Auth (signature + expiry) — never
 *     trusted from its payload alone.
 *   - The query runs on an ANON-key client carrying the user's token, so RLS
 *     (`tenant_id = current_tenant_id()`) scopes every row. The service-role
 *     client never serves user reads.
 *   - A valid token WITHOUT a tenant_id claim is a hard 403, not an empty
 *     result: current_tenant_id() would be NULL, every policy would return
 *     false, and the caller would see a plausible empty board — the silent
 *     failure mode this codebase bans. The claim is set by the custom access
 *     token hook (0001 `current_tenant_id()`).
 */

/**
 * Is this auth failure the SERVICE's fault, or the token's?
 *
 * One predicate, exported, because it existed twice — here and in
 * `lib/ops/auth.ts` — and an adversarial round found that only its DELETION was
 * caught. Narrowing it to just `AuthRetryableFetchError`, narrowing it to just
 * 429, and INVERTING it outright (`if (!retryable) return 503`) were all green,
 * on both the ops surface and every tenant read surface.
 *
 * The inversion is the whole rule backwards: a genuinely expired token returns
 * 503 so the client retries it forever, and a real GoTrue outage returns 401 so
 * every client drops its session — a gate that removes the only people who can
 * see what is happening, during the incident where that matters most.
 */
export function isRetryableAuthError(error: { name?: string; status?: unknown } | null | undefined): boolean {
  if (!error) return false;
  if (error.name === "AuthRetryableFetchError") return true;
  return typeof error.status === "number" && (error.status >= 500 || error.status === 429);
}

export interface ReadAuthOk {
  ok: true;
  tenantId: string;
  db: SupabaseClient;
  /**
   * X1.7 / X8.1 market-plane participation, resolved lazily.
   *
   * NOT a boundary — the boundary is `market_participation_ok()` in the
   * `market_read` policies (0036), because PostgREST reaches those tables
   * without passing through any route here. This exists so a gated tenant is
   * TOLD why the market is empty. Zero rows with no explanation reads as "the
   * market is quiet", which for a liquidity product is the worst available
   * failure: the customer concludes the product is useless rather than that
   * they have not signed the agreement.
   *
   * Lazy because most read routes never touch the market plane and this costs
   * two queries; a route that needs it awaits it, the rest never pay.
   *
   * The predicate itself lives in `lib/market/participation.ts` — ONE
   * definition, because two copies of an access rule drift and the copy that
   * drifts is the one that lets an unconsented firm through. I had written a
   * second copy here; it is deleted.
   */
  marketAccess: () => Promise<MarketAccess>;
}

export type { MarketAccess } from "@/lib/market/participation";
export interface ReadAuthErr {
  ok: false;
  status: number;
  error: string;
}
export type ReadAuth = ReadAuthOk | ReadAuthErr;

/** Decode a JWT payload WITHOUT verifying — verification happens via auth.getUser(). */
export function parseJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = Buffer.from(pad, "base64").toString("utf8");
    const claims: unknown = JSON.parse(json);
    return claims && typeof claims === "object" ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function bearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return m ? m[1] : null;
}

/**
 * Verify the request's bearer token and return an RLS-scoped client for it.
 * Fail-closed on missing configuration (invariant: workers/APIs say "not
 * configured" rather than degrading).
 */
export async function authenticateRead(authorization: string | null): Promise<ReadAuth> {
  const url = process.env.SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) return { ok: false, status: 500, error: "not configured (SUPABASE_URL / SUPABASE_ANON_KEY)" };

  const token = bearerToken(authorization);
  if (!token) return { ok: false, status: 401, error: "Authorization: Bearer <supabase access token> required" };

  // Per-request client: carries the user's token so PostgREST evaluates RLS
  // with auth.jwt() = this token. Not cached — tokens differ per request.
  const db = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

  // Signature + expiry verified by Supabase Auth. An UNREACHABLE auth service
  // is a 503, never a 401 — an outage must not read as "your token is bad"
  // (clients would log users out / drop sessions in response to our downtime).
  let userOk = false;
  try {
    const { data, error } = await db.auth.getUser(token);
    if (error) {
      if (isRetryableAuthError(error)) return { ok: false, status: 503, error: "auth service unavailable — retry" };
      return { ok: false, status: 401, error: "invalid or expired token" };
    }
    userOk = Boolean(data?.user);
  } catch {
    return { ok: false, status: 503, error: "auth service unreachable — retry" };
  }
  if (!userOk) return { ok: false, status: 401, error: "invalid or expired token" };

  const claims = parseJwtClaims(token);
  const tenantId = typeof claims?.tenant_id === "string" && claims.tenant_id ? claims.tenant_id : null;
  if (!tenantId) {
    return {
      ok: false,
      status: 403,
      error:
        "token has no tenant_id claim — RLS would silently return zero rows. " +
        "Configure the Supabase custom access token hook to add tenant_id (see 0001 current_tenant_id()).",
    };
  }

  return { ok: true, tenantId, db, marketAccess: () => marketAccess(supabaseAdmin(), tenantId) };
}

