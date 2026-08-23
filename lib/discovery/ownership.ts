import type { SupabaseClient } from "@supabase/supabase-js";
import { vendorFetch } from "@/lib/ais/vendor-pool";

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
  pi_club: string | null;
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
    pi_club: txt(d.pi_club), // live-verified 2026-07-29: the payload carries it (docs lag)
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

export interface OwnershipFetch {
  record: OwnershipRecord | null;
  /** why record is null: vendor_404 (free, unseen) | empty_result (billed,
   *  no rows) | imo_mismatch (rows for ANOTHER vessel — never attributed) */
  reason?: "vendor_404" | "empty_result" | "imo_mismatch";
}

/** One vessel's ownership record, or null when the vendor doesn't cover her
 *  (404 — free, and an HONEST absence: "not on the registry feed"). A row for
 *  a DIFFERENT imo is never attributed to the one requested (that would poison
 *  the registry_confirmed rung of the X16.2a ladder).
 *
 *  X40.12's 0a shape note (measured 2026-08-04): `data` is a LIST of records
 *  per imo — fields split across records, and the first match alone reads as
 *  empty ("0 of 95 resolved" until the shape was fixed). Merge non-null fields
 *  across matching records, newest `id` first. */
export async function fetchOwnership(imo: number): Promise<OwnershipFetch> {
  const apiKey = process.env.DATALASTIC_API_KEY;
  if (!apiKey) throw new OwnershipNotConfigured();
  const res = await vendorFetch(`https://api.datalastic.com/api/maritime_reports/ownership?api-key=${apiKey}&imo=${imo}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) return { record: null, reason: "vendor_404" }; // free — no credit burned
  if (!res.ok) throw new Error(`datalastic ownership ${res.status}: ${(await res.text()).slice(0, 120)}`);
  const payload = (await res.json()) as { data?: Record<string, unknown>[]; meta?: { success?: boolean } };
  if (payload.meta?.success === false || !Array.isArray(payload.data)) {
    throw new Error(`datalastic ownership: malformed or failed envelope (meta.success=${payload.meta?.success ?? "absent"})`);
  }
  const rows = payload.data.filter((r) => num(r.imo) === imo);
  if (rows.length === 0) return { record: null, reason: payload.data.length === 0 ? "empty_result" : "imo_mismatch" };
  // merge non-null fields across the records, newest id first — `modified_at`
  // is the honest recency key when the vendor's ids are not numeric (bounty:
  // a uuid-ish id used to let the OLDEST row win)
  const recency = (r: Record<string, unknown>) => num(r.id) ?? (Date.parse(String(r.modified_at ?? "")) || 0);
  const sorted = [...rows].sort((a, b) => recency(b) - recency(a));
  const merged: Record<string, unknown> = {};
  for (const r of [...sorted].reverse()) {
    for (const [k, v] of Object.entries(r)) {
      if (v != null && v !== "") merged[k] = v;
    }
  }
  return { record: ownershipFromVendor(imo, merged) };
}

export interface OwnershipSyncStats {
  fetched: number;
  stored: number;
  not_covered: number;
  /** per-imo WHY: vendor_404 (free) | empty_result (billed) | imo_mismatch */
  not_covered_detail: string[];
  aliases_written: number;
  operators_synced: number;
  stubs_created: number;
  /** X50.3: already-known hulls the vendor call was NOT spent on — a
   *  vessel_ownership row inside the ownership TTL is the bought answer. */
  already_fresh: number;
  errors: string[];
}

/** X50.3 — ownership is never re-bought: the 30-day ownership volatility
 *  class (X21.1 — the directory TTL's own class) bounds a re-check. */
export const OWNERSHIP_FRESH_MS = 30 * 86_400_000;

/**
 * Fetch + persist ownership for a set of IMOs: upsert into vessel_ownership,
 * sync vessels.operator_name from the commercial manager (operator where no
 * commercial manager) with source 'datalastic_ownership_addon', and record the
 * registry-name↔AIS-name divergence in vessel_aliases (the resolver's lane).
 * Per-IMO failures are named errors, never skips.
 *
 * X50.3 staleness rule: an IMO whose vessel_ownership row was fetched within
 * OWNERSHIP_FRESH_MS is SKIPPED (counted already_fresh) — the stored row IS
 * the bought answer; only a missing or stale record spends the vendor call.
 * A freshness read that fails fails OPEN (the sync proceeds as before, the
 * degradation named) — a dark read must never silently spend, never block.
 *
 * The caller's db MUST be able to write (service role): the rows are shared
 * reference data, not tenant-scoped — use syncOwnershipLive from request
 * paths that only hold an RLS-scoped client.
 */
export async function syncOwnership(db: SupabaseClient, imos: number[]): Promise<OwnershipSyncStats> {
  const stats: OwnershipSyncStats = { fetched: 0, stored: 0, not_covered: 0, not_covered_detail: [], aliases_written: 0, operators_synced: 0, stubs_created: 0, already_fresh: 0, errors: [] };
  const unique = [...new Set(imos)];
  // X50.3: what the book already knows, and when it was bought
  const knownFreshAt = new Map<number, string>();
  try {
    for (let i = 0; i < unique.length; i += 200) {
      const { data, error } = await db
        .from("vessel_ownership")
        .select("imo, fetched_at")
        .in("imo", unique.slice(i, i + 200));
      if (error) throw new Error(error.message);
      for (const r of data ?? []) {
        const row = r as { imo: number; fetched_at: string | null };
        if (row.fetched_at) knownFreshAt.set(row.imo, row.fetched_at);
      }
    }
  } catch (e) {
    stats.errors.push(`ownership freshness read: ${(e as Error).message.slice(0, 120)} — proceeding WITHOUT the never-re-buy guard this run (fail-open, named; X50.3)`);
    knownFreshAt.clear();
  }
  for (const imo of unique) {
    const freshAt = knownFreshAt.get(imo);
    if (freshAt && Date.now() - Date.parse(freshAt) <= OWNERSHIP_FRESH_MS) {
      stats.already_fresh++; // bought once, ever — a fresh record is the answer
      continue;
    }
    let rec: OwnershipRecord | null;
    let reason: string | undefined;
    try {
      const r = await fetchOwnership(imo);
      rec = r.record;
      reason = r.reason;
      stats.fetched++;
    } catch (e) {
      if (e instanceof OwnershipNotConfigured) throw e; // lane off — the whole run is off, say so once
      stats.errors.push(`ownership ${imo}: ${(e as Error).message}`);
      continue;
    }
    if (!rec) { stats.not_covered++; stats.not_covered_detail.push(`imo ${imo}: ${reason}`); continue; }

    // vessel_ownership.imo references vessels(imo) — a vessel the registry
    // has never seen gets a minimal IMO-keyed stub FIRST (the paid record
    // must not die on the FK), name from the registry record, never invented
    const { data: exists, error: exErr } = await db.from("vessels").select("imo").eq("imo", imo).maybeSingle();
    if (exErr) { stats.errors.push(`vessel existence check ${imo}: ${exErr.message} — the paid ownership record is NOT stored`); continue; }
    if (!exists) {
      // upsert+ignoreDuplicates: a concurrent refresh for the same unseen IMO
      // must not make the loser's paid record die on a unique violation
      const { error: sErr } = await db.from("vessels").upsert({
        imo,
        name: rec.registered_name ?? `IMO ${imo}`,
        ...(rec.dwt != null ? { dwt: rec.dwt } : {}),
        ...(rec.built_year != null ? { built_year: rec.built_year } : {}),
        ...(rec.flag != null ? { flag: rec.flag } : {}),
      }, { onConflict: "imo", ignoreDuplicates: true });
      if (sErr) { stats.errors.push(`vessel stub ${imo}: ${sErr.message} — the paid ownership record is NOT stored`); continue; }
      stats.stubs_created++;
    }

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

/**
 * syncOwnership over the SERVICE-ROLE client. The ownership rows are shared
 * reference data (vessel_ownership is RLS select-only for authenticated;
 * vessels/vessel_aliases writes are service-role-only), so a request path
 * holding only an RLS-scoped client (the copilot registry's ctx.db) must come
 * through here — otherwise every write is denied, nothing persists, and the
 * 1-credit vendor call re-burns on every read (bounty round 1, CRITICAL).
 * The service-role import lives in THIS module, not in the registry file.
 */
export async function syncOwnershipLive(imos: number[]): Promise<OwnershipSyncStats> {
  const { supabaseAdmin } = await import("@/lib/supabase-admin");
  return syncOwnership(supabaseAdmin(), imos);
}
