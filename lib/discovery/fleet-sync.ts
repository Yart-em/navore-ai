import type { SupabaseClient } from "@supabase/supabase-js";
import { directoryFresh } from "@/lib/discovery/fleet-directory";

/**
 * X45 — sync_company_fleet: company → all her REGISTRY-plane vessels, from
 * the local ownership_directory (X45.2: the vendor has no company filter —
 * probe-verified — so the index is ours). Identity per X45.1, either/or/or:
 *
 *  1. company IMO (hard): directory rows where any party IMO matches.
 *  2. registered spelling (name tier): normalized-equality match of the
 *     company's name + aliases against the three party-name fields — flagged
 *     name_keyed; rows carrying a DIFFERENT party IMO than the company's are
 *     REJECTED and logged (the Changchang/Changchun rule, structural).
 *
 * The comms name never queries anything: callers resolve aliases first.
 * Landing (X45.3): vessels stubs (registry_confirmed), vessel_ownership
 * insert-if-absent (a per-IMO fetched record is richer — never clobbered),
 * fleet_size + fleet_synced_at + a quotable fleet_sync_note on the company.
 */

export interface FleetSyncStats {
  company_id: string;
  identity_tier: "company_imo" | "name_keyed" | "none";
  matched_imo: number;
  matched_name: number;
  rejected_imo_conflict: number;
  stubs_created: number;
  ownership_written: number;
  fleet_size: number | null;
  note: string;
  errors: string[];
}

/** Corporate-suffix-tolerant normalization: "Arklow Shipping Limited" and the
 *  vendor's "Arklow Shipping" are one spelling (measured drift, 2026-08-10).
 *  Suffixes only — never sector words (stripping "Shipping" would merge half
 *  the industry). */
const SUFFIXES = new Set([
  "ltd", "limited", "inc", "co", "corp", "corporation", "company", "plc", "llc",
  "sa", "s.a", "gmbh", "ag", "as", "a.s", "bv", "b.v", "nv", "n.v", "pte", "jsc",
  "oy", "ab", "srl", "s.r.l", "doo", "d.o.o", "kg", "kft", "spa", "s.p.a", "holdings", "holding",
]);
export function normalizeCompanySpelling(name: string): string {
  const words = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/);
  while (words.length > 1 && SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join(" ");
}

interface DirRow {
  imo: number;
  registered_name: string | null;
  beneficial_owner: string | null; beneficial_owner_imo: number | null;
  operator: string | null; operator_imo: number | null;
  commercial_manager: string | null; commercial_manager_imo: number | null;
  flag: string | null; built_year: number | null; dwt: number | null;
}

const PARTY_FIELDS = [
  ["commercial_manager", "commercial_manager_imo"],
  ["operator", "operator_imo"],
  ["beneficial_owner", "beneficial_owner_imo"],
] as const;

export async function syncCompanyFleet(
  db: SupabaseClient,
  tenantId: string,
  companyId: string,
): Promise<FleetSyncStats> {
  const stats: FleetSyncStats = {
    company_id: companyId, identity_tier: "none", matched_imo: 0, matched_name: 0,
    rejected_imo_conflict: 0, stubs_created: 0, ownership_written: 0,
    fleet_size: null, note: "", errors: [],
  };

  const dir = await directoryFresh(db);
  if (!dir.fresh) {
    stats.note = `directory not pulled or stale (completed_at=${dir.completed_at ?? "never"}) — run /api/workers/ownership-directory first`;
    return stats;
  }

  const { data: co, error: coErr } = await db
    .from("companies")
    .select("id, name, company_imo")
    .eq("tenant_id", tenantId)
    .eq("id", companyId)
    .maybeSingle();
  if (coErr || !co) { stats.errors.push(`company read: ${coErr?.message ?? "not found"}`); return stats; }
  const companyImo = (co.company_imo as number | null) ?? null;

  const { data: aliasRows } = await db
    .from("company_aliases")
    .select("alias")
    .eq("tenant_id", tenantId)
    .eq("company_id", companyId)
    .limit(50);
  const spellings = new Set<string>([normalizeCompanySpelling(String(co.name))]);
  for (const a of aliasRows ?? []) {
    const n = normalizeCompanySpelling(String(a.alias));
    if (n) spellings.add(n);
  }

  // ── match the directory ──
  const byImo = new Map<number, DirRow>();
  if (companyImo != null) {
    for (const [, imoField] of PARTY_FIELDS) {
      const { data, error } = await db
        .from("ownership_directory")
        .select("imo, registered_name, beneficial_owner, beneficial_owner_imo, operator, operator_imo, commercial_manager, commercial_manager_imo, flag, built_year, dwt")
        .eq(imoField, companyImo)
        .limit(2000);
      if (error) { stats.errors.push(`directory ${imoField}: ${error.message}`); continue; }
      for (const r of (data ?? []) as DirRow[]) byImo.set(r.imo, r);
    }
  }

  const byName = new Map<number, DirRow>();
  for (const [nameField] of PARTY_FIELDS) {
    for (const spelling of spellings) {
      // QA loop-2 bug (2026-08-10): the prefilter ran the NORMALIZED spelling
      // as a plain prefix against the RAW column — "Pacific Basin Shipping
      // (HK)" never matched "pacific basin shipping hk%" because of the
      // parens, so the row died before the client-side check could accept
      // it. The pattern is TOKENIZED now: '%' between tokens tolerates any
      // punctuation/spacing; normalized EQUALITY below remains the decider.
      const pattern = spelling.split(" ").map((t) => t.replace(/[%_]/g, "")).filter(Boolean).join("%") + "%";
      const { data, error } = await db
        .from("ownership_directory")
        .select("imo, registered_name, beneficial_owner, beneficial_owner_imo, operator, operator_imo, commercial_manager, commercial_manager_imo, flag, built_year, dwt")
        .ilike(nameField, pattern)
        .limit(2000);
      if (error) { stats.errors.push(`directory ${nameField} name: ${error.message}`); continue; }
      for (const r of (data ?? []) as DirRow[]) {
        const rec = r as unknown as Record<string, unknown>;
        const partyName = rec[nameField] as string | null;
        if (!partyName || normalizeCompanySpelling(partyName) !== spelling) continue; // prefix hit ≠ same spelling
        if (byImo.has(r.imo) || byName.has(r.imo)) continue;
        const partyImo = rec[PARTY_FIELDS.find(([f]) => f === nameField)![1]] as number | null;
        if (companyImo != null && partyImo != null && partyImo !== companyImo) {
          // same spelling, DIFFERENT company IMO — the one-letter-company,
          // caught structurally (X45.1 row acceptance)
          stats.rejected_imo_conflict++;
          continue;
        }
        byName.set(r.imo, r);
      }
    }
  }

  stats.matched_imo = byImo.size;
  stats.matched_name = byName.size;
  stats.identity_tier = byImo.size > 0 ? "company_imo" : byName.size > 0 ? "name_keyed" : "none";
  const accepted = [...byImo.values(), ...byName.values()];

  if (accepted.length === 0) {
    stats.note = `no directory rows matched (tier=${stats.identity_tier}; spellings tried: ${[...spellings].join(" | ")})`;
    await db.from("companies").update({
      fleet_synced_at: new Date().toISOString(),
      fleet_sync_note: stats.note,
    }).eq("id", companyId);
    return stats;
  }

  // ── land: stubs first (FK), then ownership rows where absent ──
  const imos = accepted.map((r) => r.imo);
  const { data: existingVessels } = await db.from("vessels").select("imo").in("imo", imos.map(String));
  const haveVessel = new Set((existingVessels ?? []).map((v) => Number(v.imo)));
  for (const r of accepted) {
    if (haveVessel.has(r.imo)) continue;
    const { error } = await db.from("vessels").upsert({
      imo: r.imo,
      name: r.registered_name ?? `IMO ${r.imo}`,
      ...(r.dwt != null ? { dwt: r.dwt } : {}),
      ...(r.built_year != null ? { built_year: r.built_year } : {}),
      ...(r.flag != null ? { flag: r.flag } : {}),
    }, { onConflict: "imo", ignoreDuplicates: true });
    if (error) stats.errors.push(`stub ${r.imo}: ${error.message}`);
    else stats.stubs_created++;
  }

  const { data: existingOwn } = await db.from("vessel_ownership").select("imo").in("imo", imos.map(String));
  const haveOwn = new Set((existingOwn ?? []).map((v) => Number(v.imo)));
  for (const r of accepted) {
    if (haveOwn.has(r.imo)) continue; // the per-IMO fetched record is richer — never clobbered
    const { error } = await db.from("vessel_ownership").upsert({
      imo: r.imo,
      registered_name: r.registered_name,
      beneficial_owner: r.beneficial_owner,
      beneficial_owner_imo: r.beneficial_owner_imo,
      operator: r.operator,
      operator_imo: r.operator_imo,
      commercial_manager: r.commercial_manager,
      commercial_manager_imo: r.commercial_manager_imo,
      confirmation_tier: "registry_confirmed",
      source: "ownership_directory",
      fetched_at: new Date().toISOString(),
    }, { onConflict: "imo", ignoreDuplicates: true });
    if (error) stats.errors.push(`ownership ${r.imo}: ${error.message}`);
    else stats.ownership_written++;
  }

  stats.fleet_size = accepted.length;
  stats.note =
    `tier=${stats.identity_tier}: ${stats.matched_imo} imo-keyed + ${stats.matched_name} name-keyed` +
    (stats.rejected_imo_conflict ? ` · ${stats.rejected_imo_conflict} REJECTED on imo conflict (near-miss logged)` : "") +
    ` · stubs +${stats.stubs_created}, ownership +${stats.ownership_written}`;
  const { error: upErr } = await db.from("companies").update({
    fleet_size: accepted.length,
    fleet_synced_at: new Date().toISOString(),
    fleet_sync_note: stats.note,
  }).eq("id", companyId);
  if (upErr) stats.errors.push(`company stamp: ${upErr.message}`);
  return stats;
}

/** Service-role wrapper (the syncOwnershipLive precedent): reference-plane
 *  writes are service-role-only; RLS-scoped callers come through here. */
export async function syncCompanyFleetLive(tenantId: string, companyId: string): Promise<FleetSyncStats> {
  const { supabaseAdmin } = await import("@/lib/supabase-admin");
  return syncCompanyFleet(supabaseAdmin(), tenantId, companyId);
}
