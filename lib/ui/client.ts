"use client";

import { createClient, type SupabaseClient, type Session } from "@supabase/supabase-js";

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

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

/** Fetch a JSON API with the caller's bearer token. Errors carry their status. */
export async function api<T>(path: string, init?: RequestInit & { token?: string }): Promise<T> {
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
  return body as T;
}
