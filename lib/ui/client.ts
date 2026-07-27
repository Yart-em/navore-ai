"use client";

import { createClient, type SupabaseClient, type Session } from "@supabase/supabase-js";
import type { ZodType } from "zod";
import { checkResponse } from "@/lib/ui/contracts";

/**
 * Browser session + API access for the F12 surface.
 *
 * The product talks to the same JWT→RLS read APIs everything else uses; there
 * is no privileged browser path. Two honest failure modes are surfaced rather
 * than papered over:
 *   - not configured (no NEXT_PUBLIC_SUPABASE_* env) → the UI says so
 *   - a valid session whose token carries NO tenant_id claim → 403 from the
 *     API, which means the Supabase custom access token hook is not configured.
 *     That is a deployment prerequisite, not a bug to swallow.
 */

let cached: SupabaseClient | null = null;

export function supabaseBrowser(): SupabaseClient | null {
  if (cached) return cached;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  cached = createClient(url, key);
  return cached;
}

export const isConfigured = (): boolean => supabaseBrowser() !== null;

export async function currentSession(): Promise<Session | null> {
  const db = supabaseBrowser();
  if (!db) return null;
  const { data } = await db.auth.getSession();
  return data.session ?? null;
}

/**
 * Does this access token carry a `tenant_id` claim?
 *
 * RLS keys off that claim, so a session without it reads ZERO rows from every
 * table — the app renders as a working, completely empty product. That is the
 * state a freshly signed-up user is in until provisioning has run AND the token
 * has been refreshed, so the shell checks it rather than assuming.
 *
 * Decoding only, never verifying: the signature is checked by Supabase and by
 * every API route. A forged claim here would buy nothing — it would change what
 * this browser BELIEVES, and RLS would still return nothing.
 */
export function hasTenantClaim(accessToken: string | null | undefined): boolean {
  if (!accessToken) return false;
  const payload = accessToken.split(".")[1];
  if (!payload) return false;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(json) as { tenant_id?: unknown };
    return typeof claims.tenant_id === "string" && claims.tenant_id.length > 0;
  } catch {
    return false;
  }
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Fetch a JSON API with the caller's bearer token. Errors carry their status.
 *
 * `schema` is OPTIONAL and per call (SOW X11.5). Without it this is the same
 * function it always was — an unchecked `body as T` — because there are many
 * call sites and breaking them all would get the check reverted, not adopted.
 * With it, the response is validated against `lib/ui/contracts.ts`: loud in
 * development, reported and degraded in production.
 *
 * The cast is the bug, not the caller: `body as T` has shipped five defects
 * (object rendered as string, snake_case read camelCase, keyed object read as
 * an array, `string[]` read as `boolean`, a discarded query error) that `tsc`
 * cannot see, because it only ever checked the annotation against itself.
 */
export async function api<T>(
  path: string,
  init?: RequestInit & { token?: string },
  schema?: ZodType<T>,
): Promise<T> {
  // The tenant's access token rides this request. Refuse anything that could
  // send it off-origin — a protocol-relative "//evil.example/x" would.
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new ApiError(0, "api() takes a same-origin path beginning with a single '/'");
  }
  const token = init?.token ?? (await currentSession())?.access_token;
  if (!token) throw new ApiError(401, "not signed in");
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
  if (!res.ok) {
    const msg = (body as { error?: string } | null)?.error ?? text.slice(0, 200) ?? res.statusText;
    throw new ApiError(res.status, msg || `request failed (${res.status})`);
  }
  // The contract is checked only on the SUCCESS path. A 4xx/5xx body is an
  // error envelope, not this endpoint's shape, and validating it would report a
  // violation for every ordinary 403.
  if (schema) return checkResponse(path, schema, body);
  return body as T;
}

/**
 * `api()` with the contract required and the schema in front, so a call site
 * reads as "this endpoint returns this shape" and the type comes from the
 * schema rather than from a hand-written annotation nothing verifies.
 */
export async function apiChecked<T>(
  path: string,
  schema: ZodType<T>,
  init?: RequestInit & { token?: string },
): Promise<T> {
  return api(path, init, schema);
}
