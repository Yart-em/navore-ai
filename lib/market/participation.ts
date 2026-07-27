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
  /**
   * False when a query FAILED, as opposed to returning "no".
   *
   * Neither error was checked before, so a failed read produced
   * `inbox_connected: false` — indistinguishable from a genuinely
   * unconnected firm. The onboarding checklist then told a desk with a live,
   * ingesting inbox to go and connect one, which is precisely the disagreement
   * between the checklist and the database that reading the ONE shared
   * predicate was supposed to make impossible.
   *
   * `allowed` stays false when undetermined — this gates access, and an
   * unreadable answer must never open a gate.
   */
  determined: boolean;
}

export async function marketAccess(
  db: ReturnType<typeof supabaseAdmin>,
  tenantId: string,
): Promise<MarketAccess> {
  const [{ count: inboxes, error: inboxErr }, { data: tenant, error: tenantErr }] = await Promise.all([
    db.from("channel_accounts").select("id", { count: "exact", head: true }).eq("tenant_id", tenantId).eq("status", "active"),
    db.from("tenants").select("market_terms_accepted_at, market_terms_version").eq("id", tenantId).maybeSingle(),
  ]);
  const inbox_connected = (inboxes ?? 0) > 0;
  // Consent is version-pinned at acceptance (0039), so it is version-pinned
  // at access: a superseded acceptance closes the gate until re-consent.
  const terms_accepted =
    tenant?.market_terms_accepted_at != null && tenant.market_terms_version === MARKET_TERMS_VERSION;
  const determined = !inboxErr && !tenantErr;
  if (!determined) {
    console.error(`[marketAccess] tenant=${tenantId} undetermined`, inboxErr ?? tenantErr);
  }
  return { inbox_connected, terms_accepted, allowed: determined && inbox_connected && terms_accepted, determined };
}
