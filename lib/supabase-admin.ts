import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Service-role client for worker writes (ingestion, extraction, anonymizer).
 * Bypasses RLS BY DESIGN — this client must never be exposed to the browser.
 * Tenant isolation is enforced at the query layer by always writing explicit
 * tenant_id values resolved from channel_accounts.
 */
let cached: SupabaseClient | null = null;

export function supabaseAdmin(): SupabaseClient {
  if (cached) return cached;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Supabase is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)");
  }
  cached = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cached;
}
