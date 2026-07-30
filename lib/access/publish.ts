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
    .not("imo", "is", null) // the shared plane keys on IMO — name-only sightings stay private
    .order("last_seen_at", { ascending: false })
    .limit(1000);
  if (error) throw new Error(`access publish read: ${error.message}`);

  // the strongest access per vessel wins: direct_owner > via_broker
  const strongest = new Map<number, { access_kind: string; first_seen_at: string; last_seen_at: string }>();
  for (const r of rows ?? []) {
    if (r.imo == null) continue;
    if (r.access_kind === "registry_only") { stats.skipped_registry_only++; continue; }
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
