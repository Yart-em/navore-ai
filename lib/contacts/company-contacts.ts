/**
 * X46.7 — the company_contacts resolver/promoter. A company_contacts row
 * that CLAIMS a hull (vessel_name set) is promoted to vessel_contacts when
 * the name resolves to EXACTLY ONE hull — the same two rungs migration 0113
 * applies in bulk:
 *   1. vessels.name, unique (a name two hulls carry is never a guess);
 *   2. vessel_aliases, resolved rows at merge confidence ≥ 0.9, unique.
 * The promotion preserves the row's provenance and dates; a link already on
 * the hull (23505) makes the company row a duplicate, deleted as one.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type NameResolution = { imo: number; via: "vessels.name" | "vessel_aliases" } | null;

/** Resolve each name to one IMO or null (ambiguous/unknown alike — never a guess). */
export async function resolveVesselNameImos(
  db: SupabaseClient,
  names: string[],
): Promise<Map<string, NameResolution>> {
  const out = new Map<string, NameResolution>();
  for (const raw of names) {
    const name = raw.trim().toLowerCase();
    if (!name) { out.set(raw, null); continue; }
    const { data: vessels, error: vErr } = await db.from("vessels").select("imo").ilike("name", name);
    if (vErr) throw new Error(`vessels resolve "${name}": ${vErr.message}`);
    const exact = [...new Set((vessels ?? []).map((v) => v.imo as number))];
    if (exact.length === 1) { out.set(raw, { imo: exact[0], via: "vessels.name" }); continue; }
    if (exact.length > 1) { out.set(raw, null); continue; } // two hulls carry the name — a guess would invent the link
    const { data: aliases, error: aErr } = await db
      .from("vessel_aliases")
      .select("imo")
      .ilike("alias", name)
      .not("imo", "is", null)
      .gte("confidence", 0.9);
    if (aErr) throw new Error(`vessel_aliases resolve "${name}": ${aErr.message}`);
    const viaAlias = [...new Set((aliases ?? []).map((a) => a.imo as number))];
    out.set(raw, viaAlias.length === 1 ? { imo: viaAlias[0], via: "vessel_aliases" } : null);
  }
  return out;
}

export interface PromoteStats {
  scanned: number;
  promoted: number;
  /** the hull link already existed — the company row was its duplicate. */
  already_linked: number;
  /** no unique hull match — stays company-grade, by name. */
  kept: string[];
  errors: string[];
  wrote: boolean;
}

export async function promoteCompanyContacts(
  db: SupabaseClient,
  tenantId: string,
  opts: { write?: boolean } = {},
): Promise<PromoteStats> {
  const stats: PromoteStats = { scanned: 0, promoted: 0, already_linked: 0, kept: [], errors: [], wrote: opts.write === true };
  const { data: rows, error } = await db
    .from("company_contacts")
    .select("*")
    .eq("tenant_id", tenantId)
    .not("vessel_name", "is", null)
    .limit(5000);
  if (error) throw new Error(`company_contacts read: ${error.message}`);
  stats.scanned = (rows ?? []).length;
  const names = [...new Set((rows ?? []).map((r) => String(r.vessel_name)))];
  const resolution = await resolveVesselNameImos(db, names);

  for (const r of rows ?? []) {
    const hit = resolution.get(String(r.vessel_name)) ?? null;
    if (!hit) { stats.kept.push(String(r.vessel_name)); continue; }
    if (!opts.write) { stats.promoted++; continue; }
    const linkRow = {
      tenant_id: r.tenant_id, desk_id: r.desk_id, imo: hit.imo, vessel_name: r.vessel_name,
      contact_id: r.contact_id, company_id: r.company_id, relation: r.relation,
      access_kind: r.access_kind, evidence_source: r.evidence_source,
      first_seen_at: r.first_seen_at, last_seen_at: r.last_seen_at, n_observations: r.n_observations,
      source_message_id: r.source_message_id, speaker: r.speaker, artifact_kind: r.artifact_kind,
      source_tier: r.source_tier, as_of: r.as_of, sign: r.sign, disputed: r.disputed, ais_witness: r.ais_witness,
    };
    const { error: insErr } = await db.from("vessel_contacts").insert(linkRow);
    if (insErr && insErr.code !== "23505") {
      stats.errors.push(`${r.vessel_name} → ${hit.imo}: vessel_contacts insert — ${insErr.message} (the company row is KEPT)`);
      continue;
    }
    // 23505 = the link already exists on the hull — the company row is its duplicate
    const { error: delErr } = await db.from("company_contacts").delete().eq("id", r.id);
    if (delErr) { stats.errors.push(`${r.vessel_name}: company_contacts delete — ${delErr.message}`); continue; }
    if (insErr) stats.already_linked++;
    else stats.promoted++;
  }
  return stats;
}
