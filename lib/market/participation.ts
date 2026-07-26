import { supabaseAdmin } from "@/lib/supabase-admin";
import { MARKET_TERMS_VERSION } from "@/lib/market/terms";

/**
 * The market-plane access predicate (Market-Execution-SOW X1.7 give-to-get +
 * X8.1 consent) — ONE definition, because two copies of an access rule drift
 * and the copy that drifts is the one that lets a free-rider (or an
 * unconsented firm) through. `authenticateRead` wires this into its claims;
 * the consent UI splits it so the firm can name its unmet half.
 */

export interface MarketAccess {
  /** A connected, ingesting inbox exists (X1.7). */
  inbox_connected: boolean;
  /** The participation agreement was accepted by an owner (X8.1). */
  terms_accepted: boolean;
  /** Both halves. Read access to the market plane requires allowed=true. */
  allowed: boolean;
}

export async function marketAccess(
  db: ReturnType<typeof supabaseAdmin>,
  tenantId: string,
): Promise<MarketAccess> {
  const [{ count: inboxes }, { data: tenant }] = await Promise.all([
    db.from("channel_accounts").select("id", { count: "exact", head: true }).eq("tenant_id", tenantId).eq("status", "active"),
    db.from("tenants").select("market_terms_accepted_at, market_terms_version").eq("id", tenantId).maybeSingle(),
  ]);
  const inbox_connected = (inboxes ?? 0) > 0;
  // Consent is version-pinned at acceptance (0039), so it is version-pinned
  // at access: a superseded acceptance closes the gate until re-consent.
  const terms_accepted =
    tenant?.market_terms_accepted_at != null && tenant.market_terms_version === MARKET_TERMS_VERSION;
  return { inbox_connected, terms_accepted, allowed: inbox_connected && terms_accepted };
}
