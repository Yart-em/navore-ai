import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * X45.1a — the COMMERCIAL-CONTROL fleet plane.
 *
 * fleet-sync (X45.1) builds the REGISTRY plane: the tonnage a company owns or
 * manages per the ownership directory (company_imo | name_keyed tiers). This
 * module is the SECOND plane: tonnage a company CONTROLS commercially without
 * owning it — TC operators and time-charterers running other people's hulls —
 * accrued from EVIDENCE: circulars naming operator+vessels, TC disclosures.
 *
 * Every link is `kind: 'commercial_control'` with its source, the evidence's
 * own date, and a validity window. A link past its window drops out of
 * "controls now" (the readers below filter it) and stays in history — the row
 * is never deleted by the window, so "what did she control in May" stays
 * answerable.
 *
 * Keying (the doctrine the whole plane hangs on): company IMO when the
 * company carries one, else the verified domain — NEVER the comms name
 * (X39.1 rungs 1–2; a name is a claim, not an identity, and the risk gate
 * inherits through these keys — a fuzzy key would be a fuzzy inheritance).
 * A company with neither rung reachable is a NAMED REFUSAL, not a name-keyed
 * row.
 */

export interface CommercialControlEvidence {
  /** the controlled hull — imo when known; a name-only link still writes (the
   *  registry lane may resolve her later) but never keys inheritance */
  imo?: number | null;
  vessel_name?: string | null;
  /** where the claim came from — 'circular:<message_id>' | 'tc_disclosure:<id>' */
  source: string;
  /** the evidence's own date (ISO) — never the ingestion clock */
  source_date: string;
  /** the window the control claim covers; valid_from defaults to source_date,
   *  null valid_until = open-ended */
  valid_from?: string | null;
  valid_until?: string | null;
}

export interface CommercialControlCompany {
  id?: string | null;
  company_imo?: number | null;
  domain?: string | null;
  name?: string | null; // carried for refusal text only — NEVER a key
}

export interface CommercialControlStats {
  key: string | null;
  links_written: number;
  links_existing: number;
  windows_extended: number;
  refusals: string[];
  errors: string[];
}

/** The inheritance key for a company on this plane: co:imo rung 1, co:domain
 *  rung 2, null otherwise. The comms name never reaches this function's
 *  output — that is the whole rule. */
export function commercialControlKey(company: { company_imo?: number | null; domain?: string | null }): string | null {
  if (company.company_imo != null && company.company_imo > 0) return `co:imo:${company.company_imo}`;
  const d = company.domain?.trim().toLowerCase();
  return d ? `co:domain:${d}` : null;
}

export interface CommercialLink {
  id: string;
  company_id: string | null;
  company_imo: number | null;
  domain: string | null;
  imo: number | null;
  vessel_name: string | null;
  kind: string;
  source: string;
  source_date: string;
  valid_from: string;
  valid_until: string | null;
}

/** "Controls now", pure: inside the validity window. Open-ended (null
 *  valid_until) never expires; a garbage date is NOT current (never invent
 *  validity). The filter lives in JS, not SQL, so the behaviour is pinned
 *  against any store — including one that cannot evaluate the predicate. */
export function linkIsCurrent(link: { valid_from: string; valid_until: string | null }, now: Date): boolean {
  const from = Date.parse(link.valid_from);
  if (!Number.isFinite(from) || from > now.getTime()) return false;
  if (link.valid_until == null) return true;
  const until = Date.parse(link.valid_until);
  if (!Number.isFinite(until)) return false;
  return until > now.getTime();
}

/**
 * Accrue evidence onto a company's commercial fleet. One circular naming her
 * as operator of two hulls = two links; one TC disclosure = one link. The
 * same (hull, source) re-heard with a LATER window end extends valid_until
 * (the living refresh); an exact re-hear is `links_existing`, never a dup.
 */
export async function accrueCommercialControl(
  db: SupabaseClient,
  tenantId: string,
  company: CommercialControlCompany,
  items: CommercialControlEvidence[],
): Promise<CommercialControlStats> {
  const stats: CommercialControlStats = {
    key: commercialControlKey(company), links_written: 0, links_existing: 0,
    windows_extended: 0, refusals: [], errors: [],
  };
  if (!stats.key) {
    stats.refusals.push(
      `company ${company.id ?? company.name ?? "?"} has NO company IMO and NO verified domain — ` +
      `the comms name never keys the commercial-control plane (X45.1a); ${items.length} item(s) refused, nothing written`,
    );
    return stats;
  }
  const byImo = company.company_imo != null && company.company_imo > 0;
  const domain = company.domain?.trim().toLowerCase() ?? null;

  // the company's existing links, read once — dedupe + window extension
  const keyCol = byImo ? "company_imo" : "domain";
  const keyVal: string | number = byImo ? company.company_imo! : domain!;
  const { data: existingRows, error: exErr } = await db
    .from("commercial_control_links")
    .select("id, imo, vessel_name, kind, source, valid_until")
    .eq("tenant_id", tenantId)
    .eq(keyCol, keyVal)
    .limit(2000);
  if (exErr) { stats.errors.push(`existing links read: ${exErr.message}`); return stats; }
  const existing = (existingRows ?? []) as Pick<CommercialLink, "id" | "imo" | "vessel_name" | "kind" | "source" | "valid_until">[];

  for (const item of items) {
    if (item.imo == null && !item.vessel_name?.trim()) {
      stats.refusals.push(`${item.source}: no imo and no vessel name — an unidentifiable hull never accrues (named, not dropped)`);
      continue;
    }
    if (!item.source?.trim()) {
      stats.refusals.push(`${item.vessel_name ?? item.imo}: no source — a control claim without provenance is not a link`);
      continue;
    }
    if (!item.source_date || !Number.isFinite(Date.parse(item.source_date))) {
      stats.refusals.push(`${item.vessel_name ?? item.imo} via ${item.source}: no parseable source_date — the evidence's own date is mandatory, the ingestion clock is not a substitute`);
      continue;
    }
    const validFrom = item.valid_from ?? item.source_date;
    if (item.valid_until != null && !Number.isFinite(Date.parse(item.valid_until))) {
      stats.refusals.push(`${item.vessel_name ?? item.imo} via ${item.source}: unparseable valid_until — the window stays unwritten rather than invented`);
      continue;
    }
    const dupe = existing.find((l) =>
      l.kind === "commercial_control" && l.source === item.source &&
      (item.imo != null ? l.imo === item.imo : (l.imo == null && l.vessel_name === item.vessel_name?.trim())),
    );
    if (dupe) {
      // the living refresh: a later window end extends, never duplicates
      if (item.valid_until != null && (dupe.valid_until == null || Date.parse(item.valid_until) > Date.parse(dupe.valid_until))) {
        if (dupe.valid_until != null) {
          const { error } = await db.from("commercial_control_links")
            .update({ valid_until: item.valid_until }).eq("id", dupe.id);
          if (error) stats.errors.push(`window extend ${dupe.id}: ${error.message}`);
          else stats.windows_extended++;
        } // null valid_until is open-ended — already the widest window
      }
      stats.links_existing++;
      continue;
    }
    const { error } = await db.from("commercial_control_links").insert({
      tenant_id: tenantId,
      company_id: company.id ?? null,
      company_imo: byImo ? company.company_imo! : null,
      domain,
      imo: item.imo ?? null,
      vessel_name: item.vessel_name?.trim() || null,
      kind: "commercial_control",
      source: item.source,
      source_date: item.source_date,
      valid_from: validFrom,
      valid_until: item.valid_until ?? null,
    });
    if (error) stats.errors.push(`link ${item.vessel_name ?? item.imo} via ${item.source}: ${error.message}`);
    else stats.links_written++;
  }
  return stats;
}

/** All the company's links, split by the window: `current` is "controls now",
 *  `history` is everything (current included — the expired rows stay). */
export async function commercialFleetNow(
  db: SupabaseClient,
  tenantId: string,
  company: CommercialControlCompany,
  now: Date = new Date(),
): Promise<{ key: string | null; current: CommercialLink[]; history: CommercialLink[]; error: string | null }> {
  const key = commercialControlKey(company);
  if (!key) return { key: null, current: [], history: [], error: "no company IMO and no verified domain — the comms name never queries this plane (X45.1a)" };
  const byImo = company.company_imo != null && company.company_imo > 0;
  const { data, error } = await db
    .from("commercial_control_links")
    .select("id, company_id, company_imo, domain, imo, vessel_name, kind, source, source_date, valid_from, valid_until")
    .eq("tenant_id", tenantId)
    .eq(byImo ? "company_imo" : "domain", byImo ? company.company_imo! : company.domain!.trim().toLowerCase())
    .order("source_date", { ascending: false })
    .limit(2000);
  if (error) return { key, current: [], history: [], error: error.message };
  const history = (data ?? []) as CommercialLink[];
  return { key, current: history.filter((l) => linkIsCurrent(l, now)), history, error: null };
}

/**
 * The risk-gate read (X45.1a, the operatorFor hook's second half): the
 * inheritance keys of the hull's CURRENT commercial controllers — co:imo when
 * the controlling company carries an IMO, co:domain on the verified domain
 * otherwise. Only links inside their validity window produce keys: an expired
 * TC link inherits nothing (it stays in history, quotable via
 * commercialFleetNow). A hull with no current links yields an empty list —
 * the registry plane alone decides her inheritance, as before.
 */
export async function commercialControlKeysForImo(
  db: SupabaseClient,
  tenantId: string,
  imo: number,
  now: Date = new Date(),
): Promise<{ key: string; display: string }[]> {
  const { data, error } = await db
    .from("commercial_control_links")
    .select("company_imo, domain, valid_from, valid_until")
    .eq("tenant_id", tenantId)
    .eq("imo", imo)
    .eq("kind", "commercial_control")
    .limit(50);
  if (error) throw new Error(`commercial_control_links read ${imo}: ${error.message}`);
  const out: { key: string; display: string }[] = [];
  for (const l of (data ?? []) as Pick<CommercialLink, "company_imo" | "domain" | "valid_from" | "valid_until">[]) {
    if (!linkIsCurrent(l, now)) continue; // history — not "controls now"
    const key = commercialControlKey(l);
    if (key && !out.some((k) => k.key === key)) out.push({ key, display: key });
  }
  return out;
}

/** Service-role wrapper (the syncCompanyFleetLive precedent): the links are
 *  reference-grade writes; RLS-scoped callers come through here. */
export async function accrueCommercialControlLive(
  tenantId: string,
  company: CommercialControlCompany,
  items: CommercialControlEvidence[],
): Promise<CommercialControlStats> {
  const { supabaseAdmin } = await import("@/lib/supabase-admin");
  return accrueCommercialControl(supabaseAdmin(), tenantId, company, items);
}
