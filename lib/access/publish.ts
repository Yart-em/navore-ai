import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { contributorHashHex } from "@/lib/pipeline/anonymize";
import { appendAuditLog } from "@/lib/audit";

/**
 * X32 — the access ledger publisher. From the desk's OWN vessel_contacts to
 * the shared plane: what crosses is the SHAPE of the access, never its
 * identity (X32.2 — imo, access_kind, contributor_hash, embargo quartet; no
 * desk name, no contact name, no company name).
 *
 *   - registry_only is never published (X32.4): knowing an owner's NAME
 *     without ever reaching anyone is not access, and presenting it as a
 *     route is a lie the requesting desk acts on;
 *   - reachability decays (X32.5): last_seen_at rides the row and the route
 *     is published with its age;
 *   - the embargo is the ladder's relationship end: 12h from the last proven
 *     contact (lib/market/embargo's fixture class).
 */

const RELATIONSHIP_EMBARGO_HOURS = 12;

/**
 * X32.3: the route's publisher among candidate holders. The contributor hash
 * is one-way by design, but it is VERIFIABLE forward — hash each candidate
 * and keep the exact match (bounty #5: freshest-row-wins let a tenant who
 * never published the route decide its fate). ANON_SALT missing fails
 * closed: no holder, no intro.
 */
export function publisherTenant(
  candidates: { tenant_id: string }[],
  contributorHash: string,
): string | null {
  for (const c of candidates) {
    try {
      if (contributorHashHex(c.tenant_id) === contributorHash) return c.tenant_id;
    } catch {
      return null;
    }
  }
  return null;
}

export interface AccessPublishStats {
  tenant_id: string;
  candidates: number;
  published: number;
  refreshed: number;
  skipped_registry_only: number;
  errors: string[];
}

export async function runAccessPublish(tenantId: string, dbOverride?: SupabaseClient): Promise<AccessPublishStats> {
  const db = dbOverride ?? supabaseAdmin();
  const stats: AccessPublishStats = { tenant_id: tenantId, candidates: 0, published: 0, refreshed: 0, skipped_registry_only: 0, errors: [] };

  const { data: rows, error } = await db
    .from("vessel_contacts")
    .select("imo, access_kind, first_seen_at, last_seen_at, n_observations")
    .eq("tenant_id", tenantId)
    .gt("sign", 0) // X39.2: a NEGATIVE link is a denial on record — publishing it as a route would leak "they said NOT theirs" as access (bounty)
    .not("imo", "is", null) // the shared plane keys on IMO — name-only sightings stay private
    .order("last_seen_at", { ascending: false })
    .limit(1000);
  if (error) throw new Error(`access publish read: ${error.message}`);

  /*
   * The strongest access per vessel wins — with a recency bound (bounty #9,
   * X32.5's spirit): only rows proven in the last 365 days compete on KIND,
   * so a two-year-old direct_owner claim never outranks yesterday's active
   * broker. A vessel with nothing fresh publishes nothing this run — a stale
   * route row that already exists keeps its age on the read side, exactly as
   * X32.5 intends ("published WITH its age"), and the intro holder check
   * (freshest row) decides what that age is worth.
   */
  const FRESH_MS = 365 * 86_400_000;
  const now = Date.now();
  const strongest = new Map<number, { access_kind: string; first_seen_at: string; last_seen_at: string }>();
  for (const r of rows ?? []) {
    if (r.imo == null) continue;
    if (r.access_kind === "registry_only") { stats.skipped_registry_only++; continue; }
    if (now - Date.parse(r.last_seen_at as string) > FRESH_MS) continue;
    stats.candidates++;
    const imo = r.imo as number;
    const cur = strongest.get(imo);
    if (!cur || (cur.access_kind !== "direct_owner" && r.access_kind === "direct_owner")) {
      strongest.set(imo, {
        access_kind: r.access_kind as string,
        first_seen_at: r.first_seen_at as string,
        last_seen_at: r.last_seen_at as string,
      });
    }
  }

  let hash: string;
  try {
    hash = contributorHashHex(tenantId);
  } catch (e) {
    // without attribution the plane cannot run — fail closed, fail loud
    throw new Error(`contributor hash failed (ANON_SALT configured?): ${(e as Error).message}`);
  }

  for (const [imo, best] of strongest) {
    const lastSeen = new Date(best.last_seen_at);
    const releaseAt = new Date(lastSeen.getTime() + RELATIONSHIP_EMBARGO_HOURS * 3600_000).toISOString();
    const { error: insErr } = await db.from("access_routes").insert({
      imo,
      access_kind: best.access_kind,
      contributor_hash: hash,
      heard_at: best.first_seen_at,
      last_seen_at: best.last_seen_at,
      release_at: releaseAt,
    });
    if (insErr && insErr.code === "23505") {
      // the living route: recency + kind refresh (a desk that upgraded to a
      // direct owner sees its route strengthen)
      const { error: upErr } = await db
        .from("access_routes")
        .update({ access_kind: best.access_kind, last_seen_at: best.last_seen_at, release_at: releaseAt })
        .eq("imo", imo)
        .eq("contributor_hash", hash);
      if (upErr) { stats.errors.push(`${imo}: refresh — ${upErr.message}`); continue; }
      stats.refreshed++;
    } else if (insErr) {
      stats.errors.push(`${imo}: publish — ${insErr.message}`);
    } else {
      stats.published++;
    }
  }

  await appendAuditLog(db, "worker:access-publish", { tenant_id: tenantId, stats });
  return stats;
}

export async function runAccessPublishAll(limit: number, dbOverride?: SupabaseClient): Promise<AccessPublishStats[]> {
  const db = dbOverride ?? supabaseAdmin();
  const { data, error } = await db.from("channel_accounts").select("tenant_id").limit(200);
  if (error) throw new Error(`tenant scan: ${error.message}`);
  const tenants = [...new Set((data ?? []).map((r) => r.tenant_id as string))].slice(0, Math.max(1, limit));
  const out: AccessPublishStats[] = [];
  for (const t of tenants) {
    try {
      out.push(await runAccessPublish(t, db));
    } catch (e) {
      out.push({ tenant_id: t, candidates: 0, published: 0, refreshed: 0, skipped_registry_only: 0, errors: [(e as Error).message] });
    }
  }
  return out;
}
