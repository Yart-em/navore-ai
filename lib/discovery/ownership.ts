import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * X16.1 — the Datalastic Vessel Ownership add-on (PURCHASED & live-verified
 * 2026-07-29): `GET https://api.datalastic.com/api/maritime_reports/ownership`
 * — 1 credit per vessel, 404s free, 600 req/min. This is the registry rung of
 * the X16.2a confirmation ladder: a record from here is `registry_confirmed`
 * by construction, and name similarity is never evidence at any tier.
 *
 * VERIFIED against docs.datalastic.com (Maritime Reports → Vessel Ownership,
 * 2026-07-28): `data` is ALWAYS an array (the endpoint also filters by company
 * name); documented fields per row: imo (string), vessel_name (the REGISTRY
 * name — diverges from the AIS broadcast name), beneficial_owner(+_country),
 * operator(+_country), technical_manager(+_country), commercial_manager
 * (+_country), flag_name, class1_code, built_year (STRING), dwt_design,
 * modified_at. The docs show NO company-IMO fields; the live verification
 * recorded them (FG Denizcilik co-IMO 5825313) — the `<party>_imo` reads below
 * tolerate that superset and stay null where the vendor sends nothing. Nulls
 * are the vendor's honest "not covered", never a parse failure (HENKE class:
 * all parties null — the X16.2 waterfall is the fallback).
 */

export interface OwnershipRecord {
  imo: number;
  registered_name: string | null;
  beneficial_owner: string | null;
  beneficial_owner_imo: number | null;
  beneficial_owner_country: string | null;
  operator: string | null;
  operator_imo: number | null;
  operator_country: string | null;
  technical_manager: string | null;
  technical_manager_imo: number | null;
  technical_manager_country: string | null;
  commercial_manager: string | null;
  commercial_manager_imo: number | null;
  commercial_manager_country: string | null;
  flag: string | null;
  class_society: string | null;
  built_year: number | null;
  dwt: number | null;
}

const num = (x: unknown): number | null => {
  if (x == null || (typeof x === "string" && x.trim() === "")) return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};
const txt = (x: unknown): string | null =>
  typeof x === "string" && x.trim() ? x.trim() : null;

/** Map one vendor row (documented names; _imo superset tolerated). */
export function ownershipFromVendor(imo: number, d: Record<string, unknown>): OwnershipRecord {
  return {
    imo,
    registered_name: txt(d.vessel_name),
    beneficial_owner: txt(d.beneficial_owner),
    beneficial_owner_imo: num(d.beneficial_owner_imo),
    beneficial_owner_country: txt(d.beneficial_owner_country),
    operator: txt(d.operator),
    operator_imo: num(d.operator_imo),
    operator_country: txt(d.operator_country),
    technical_manager: txt(d.technical_manager),
    technical_manager_imo: num(d.technical_manager_imo),
    technical_manager_country: txt(d.technical_manager_country),
    commercial_manager: txt(d.commercial_manager),
    commercial_manager_imo: num(d.commercial_manager_imo),
    commercial_manager_country: txt(d.commercial_manager_country),
    flag: txt(d.flag_name),
    class_society: txt(d.class1_code),
    built_year: num(d.built_year), // documented as a STRING ("2023")
    dwt: num(d.dwt_design),
  };
}

export class OwnershipNotConfigured extends Error {
  constructor() {
    super("DATALASTIC_API_KEY is not set — the ownership lane (X16.1) is off, operator resolution falls back to the X16.2 waterfall (named, not hidden)");
    this.name = "OwnershipNotConfigured";
  }
}

/** One vessel's ownership record, or null when the vendor doesn't cover her
 *  (404 — free, and an HONEST absence: "not on the registry feed"). */
export async function fetchOwnership(imo: number): Promise<OwnershipRecord | null> {
  const apiKey = process.env.DATALASTIC_API_KEY;
  if (!apiKey) throw new OwnershipNotConfigured();
  const res = await fetch(`https://api.datalastic.com/api/maritime_reports/ownership?api-key=${apiKey}&imo=${imo}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) return null; // vessel not on the registry feed — no credit burned
  if (!res.ok) throw new Error(`datalastic ownership ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const payload = (await res.json()) as { data?: Record<string, unknown>[]; meta?: { success?: boolean } };
  if (payload.meta?.success === false || !Array.isArray(payload.data)) {
    throw new Error(`datalastic ownership: malformed or failed envelope (meta.success=${payload.meta?.success ?? "absent"})`);
  }
  const row = payload.data.find((r) => num(r.imo) === imo) ?? payload.data[0];
  if (!row) return null; // empty array — covered neither confirmed nor errored
  return ownershipFromVendor(imo, row);
}

export interface OwnershipSyncStats {
  fetched: number;
  stored: number;
  not_covered: number;
  aliases_written: number;
  operators_synced: number;
  errors: string[];
}

/**
 * Fetch + persist ownership for a set of IMOs: upsert into vessel_ownership,
 * sync vessels.operator_name from the commercial manager (operator where no
 * commercial manager) with source 'datalastic_ownership_addon', and record the
 * registry-name↔AIS-name divergence in vessel_aliases (the resolver's lane).
 * Per-IMO failures are named errors, never skips.
 */
export async function syncOwnership(db: SupabaseClient, imos: number[]): Promise<OwnershipSyncStats> {
  const stats: OwnershipSyncStats = { fetched: 0, stored: 0, not_covered: 0, aliases_written: 0, operators_synced: 0, errors: [] };
  for (const imo of [...new Set(imos)]) {
    let rec: OwnershipRecord | null;
    try {
      rec = await fetchOwnership(imo);
      stats.fetched++;
    } catch (e) {
      if (e instanceof OwnershipNotConfigured) throw e; // lane off — the whole run is off, say so once
      stats.errors.push(`ownership ${imo}: ${(e as Error).message}`);
      continue;
    }
    if (!rec) { stats.not_covered++; continue; }

    const { error } = await db.from("vessel_ownership").upsert({
      ...rec,
      confirmation_tier: "registry_confirmed",
      source: "datalastic_ownership_addon",
      fetched_at: new Date().toISOString(),
    });
    if (error) { stats.errors.push(`ownership upsert ${imo}: ${error.message}`); continue; }
    stats.stored++;

    // the operator lane (0057): commercial manager first — that is who fixes
    // her; never overwrite a manual entry with nothing
    const operatorName = rec.commercial_manager ?? rec.operator;
    if (operatorName) {
      const { error: oErr } = await db.from("vessels").update({
        operator_name: operatorName,
        operator_source: "datalastic_ownership_addon",
      }).eq("imo", imo);
      if (oErr) stats.errors.push(`operator sync ${imo}: ${oErr.message}`);
      else stats.operators_synced++;
    }

    // alias lane: the registry name diverges from the AIS broadcast name
    // (POLKOVNIK FESENKO V.K. broadcasts KIRILOVICH) — both must resolve
    if (rec.registered_name) {
      const { data: v } = await db.from("vessels").select("name").eq("imo", imo).maybeSingle();
      const current = (v?.name as string | null) ?? null;
      if (current && current.trim().toUpperCase() !== rec.registered_name.trim().toUpperCase()) {
        const { error: aErr } = await db.from("vessel_aliases").upsert(
          { alias: rec.registered_name, imo, confidence: 1.0, source: "datalastic_ownership_addon" },
          { onConflict: "alias,imo" },
        );
        if (aErr) stats.errors.push(`alias ${imo}: ${aErr.message}`);
        else stats.aliases_written++;
      }
    }
  }
  return stats;
}
