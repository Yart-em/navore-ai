/**
 * X42.15(d) — book-first reconciliation (Artem, verbatim intent: "never
 * enrich a contact we already hold"), and the shared company attach the
 * resolve lanes write through.
 *
 * Before ANY discovery spend: match the resolved company against the book —
 * X39.1 hard identity first (company_imo), then the X39.6-normalized name
 * (company_aliases is the spelling mirror, written normalized at write time).
 * A book hit with channel-bearing contacts means the contact EXISTS: link
 * and mark enrichment not-needed (enriched_at stamped, the rotation skips).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeCompanyName } from "@/lib/companies/identity";

export interface BookFirstHit {
  companyId: string;
  /** contacts under the company carrying at least one email/wa channel. */
  channelContacts: number;
  matchedBy: "company_imo" | "alias" | "name";
}

/** The X39 identity get-or-create + the domain persist (X42.15a). */
export async function attachCompany(
  db: SupabaseClient,
  tenantId: string,
  input: {
    name: string;
    company_imo?: number | null;
    country?: string | null;
    domain?: string | null;
    /** where the domain came from ('ladder_0b_lite' for X42.15(a)) — fill-in only */
    domain_source?: string | null;
  },
): Promise<{ companyId: string; created: boolean; matchedBy: BookFirstHit["matchedBy"] | null }> {
  const norm = normalizeCompanyName(input.name);
  const { data: rows, error } = await db
    .from("companies")
    .select("id, name, company_imo, country, domain")
    .eq("tenant_id", tenantId)
    .limit(1000);
  if (error) throw new Error(`attachCompany read: ${error.message}`);
  const imoHit = input.company_imo != null
    ? (rows ?? []).find((r) => r.company_imo != null && r.company_imo === input.company_imo)
    : undefined;
  const nameHit = (rows ?? []).find((r) => normalizeCompanyName(String(r.name)) === norm);
  const hit = imoHit ?? nameHit;
  if (hit) {
    // fill-in only — an existing value is never overwritten by a later lane
    const fill: Record<string, unknown> = {};
    if (hit.company_imo == null && input.company_imo != null) fill.company_imo = input.company_imo;
    if (hit.country == null && input.country != null) fill.country = input.country;
    if (hit.domain == null && input.domain != null) fill.domain = input.domain;
    if (Object.keys(fill).length > 0) {
      const { error: fErr } = await db.from("companies").update(fill).eq("id", hit.id as string);
      if (fErr) throw new Error(`attachCompany fill: ${fErr.message}`);
    }
    return { companyId: hit.id as string, created: false, matchedBy: imoHit ? "company_imo" : "name" };
  }
  const { data: created, error: insErr } = await db
    .from("companies")
    .insert({
      tenant_id: tenantId,
      name: input.name.trim(),
      sanctions_status: "unknown",
      company_imo: input.company_imo ?? null,
      country: input.country ?? null,
      domain: input.domain ?? null,
      ...(input.domain_source ? { classification: { domain_source: input.domain_source } } : {}),
    })
    .select("id")
    .single();
  if (insErr) throw new Error(`attachCompany insert: ${insErr.message}`);
  return { companyId: created.id as string, created: true, matchedBy: null };
}

/**
 * Book-first reconciliation: find the resolved company on the book, then
 * count its channel-bearing contacts. hasChannels ⇒ enrichment not-needed.
 */
export async function bookFirstLookup(
  db: SupabaseClient,
  tenantId: string,
  input: { name: string; company_imo?: number | null },
): Promise<BookFirstHit | null> {
  const norm = normalizeCompanyName(input.name);
  // hard identity first (X39.1), then the alias mirror (X39.6), then the name
  if (input.company_imo != null) {
    const { data: byImo } = await db
      .from("companies")
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("company_imo", input.company_imo)
      .limit(1)
      .maybeSingle();
    if (byImo) {
      const n = await channelContactCount(db, tenantId, byImo.id as string);
      return { companyId: byImo.id as string, channelContacts: n, matchedBy: "company_imo" };
    }
  }
  const { data: aliasRows } = await db
    .from("company_aliases")
    .select("company_id, alias")
    .eq("tenant_id", tenantId)
    .limit(2000);
  const aliasHit = (aliasRows ?? []).find((a) => normalizeCompanyName(String(a.alias)) === norm);
  if (aliasHit) {
    const n = await channelContactCount(db, tenantId, aliasHit.company_id as string);
    return { companyId: aliasHit.company_id as string, channelContacts: n, matchedBy: "alias" };
  }
  const { data: nameRows } = await db
    .from("companies")
    .select("id, name")
    .eq("tenant_id", tenantId)
    .limit(1000);
  const nameHit = (nameRows ?? []).find((r) => normalizeCompanyName(String(r.name)) === norm);
  if (nameHit) {
    const n = await channelContactCount(db, tenantId, nameHit.id as string);
    return { companyId: nameHit.id as string, channelContacts: n, matchedBy: "name" };
  }
  return null;
}

async function channelContactCount(db: SupabaseClient, tenantId: string, companyId: string): Promise<number> {
  const { data: contacts, error } = await db
    .from("contacts")
    .select("id, channel_ids")
    .eq("tenant_id", tenantId)
    .eq("company_id", companyId)
    .limit(200);
  if (error) throw new Error(`book-first contacts: ${error.message}`);
  let n = 0;
  for (const c of contacts ?? []) {
    const ids = (c.channel_ids ?? {}) as { email?: unknown[]; wa?: unknown[] };
    if ((ids.email?.length ?? 0) > 0 || (ids.wa?.length ?? 0) > 0) n++;
  }
  return n;
}
