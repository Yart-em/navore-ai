/**
 * X42.15(d) — book-first reconciliation, three surfaces (Artem, verbatim
 * intent: "never enrich a contact we already hold"; the SOW's own expansion):
 *
 *   1. hard identity — company_imo (X39.1);
 *   2. the alias mirror + name normalization — a roster label "Cedar Marine"
 *      IS the registry's "Cedar Marine Services SAL" (normalized prefix rule:
 *      the shorter name leads the longer, ≥6 chars — never a substring guess);
 *   3. channels in digit/lowercase form AND the campaign/outreach recipients —
 *      a `campaign_send` STUB (no company_id, no title) is invisible to a
 *      domain search but findable by its phone/email, and by the outreach row
 *      that carries it as a recipient. Stubs found by channel are LINKED
 *      (company_id filled), so the next send creates a real company-linked
 *      contact, never another bare stub.
 *
 * A book hit with channel-bearing contacts (or a linked stub) means the
 * contact EXISTS: enrichment is marked not-needed (enriched_at stamped, the
 * rotation skips).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeCompanyName } from "@/lib/companies/identity";

export interface BookFirstHit {
  companyId: string;
  /** contacts under the company carrying at least one email/wa channel. */
  channelContacts: number;
  matchedBy: "company_imo" | "alias" | "name" | "channel" | "campaign_recipient";
  /** stub contacts found by channel with company_id NULL — link them to this
   *  company (the send path then creates real company-linked contacts). */
  stubContactIds: string[];
}

/** Normalized equality OR a ≥6-char prefix lead ("cedar marine" ⊂ "cedar marine services sal"). */
export function companyNameMatches(a: string, b: string): boolean {
  const na = normalizeCompanyName(a);
  const nb = normalizeCompanyName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  return short.length >= 6 && long.startsWith(short);
}

export interface BookFirstInput {
  name: string;
  company_imo?: number | null;
  /** channels the resolve outcome carried — surface 3 (digit/lowercase form). */
  contacts?: { emails?: string[]; phones?: string[] };
}

export async function bookFirstLookup(
  db: SupabaseClient,
  tenantId: string,
  input: BookFirstInput,
): Promise<BookFirstHit | null> {
  // ── surface 1: hard identity (X39.1)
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
      return { companyId: byImo.id as string, channelContacts: n, matchedBy: "company_imo", stubContactIds: [] };
    }
  }

  // ── surface 2: the alias mirror + prefix-name normalization
  const norm = normalizeCompanyName(input.name);
  const { data: aliasRows } = await db
    .from("company_aliases")
    .select("company_id, alias")
    .eq("tenant_id", tenantId)
    .limit(2000);
  const aliasHit = (aliasRows ?? []).find((a) => companyNameMatches(String(a.alias), input.name));
  if (aliasHit) {
    const n = await channelContactCount(db, tenantId, aliasHit.company_id as string);
    return { companyId: aliasHit.company_id as string, channelContacts: n, matchedBy: "alias", stubContactIds: [] };
  }
  const { data: nameRows } = await db
    .from("companies")
    .select("id, name")
    .eq("tenant_id", tenantId)
    .limit(1000);
  const nameHit = (nameRows ?? []).find((r) => companyNameMatches(String(r.name), input.name));
  if (nameHit) {
    const n = await channelContactCount(db, tenantId, nameHit.id as string);
    return { companyId: nameHit.id as string, channelContacts: n, matchedBy: "name", stubContactIds: [] };
  }

  // ── surface 3: channels in digit/lowercase form — the stub is invisible to
  // a domain search, never to its own phone/email
  const emails = (input.contacts?.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
  const phoneDigits = (input.contacts?.phones ?? []).map((p) => p.replace(/[^\d]/g, "")).filter((d) => d.length >= 7);
  if (emails.length || phoneDigits.length) {
    const { data: contacts, error: cErr } = await db
      .from("contacts")
      .select("id, company_id, channel_ids")
      .eq("tenant_id", tenantId)
      .limit(3000);
    if (cErr) throw new Error(`book-first channels: ${cErr.message}`);
    const channelHit = (contacts ?? []).find((c) => {
      const ids = (c.channel_ids ?? {}) as { email?: (string | { v: string })[]; wa?: (string | { v: string })[] };
      for (const e of ids.email ?? []) {
        const v = String(typeof e === "string" ? e : e.v).trim().toLowerCase();
        if (v && emails.includes(v)) return true;
      }
      for (const w of ids.wa ?? []) {
        const d = String(typeof w === "string" ? w : w.v).replace(/[^\d]/g, "");
        if (d && phoneDigits.some((p) => d === p || d.endsWith(p) || p.endsWith(d))) return true;
      }
      return false;
    });
    if (channelHit) {
      if (channelHit.company_id) {
        const n = await channelContactCount(db, tenantId, channelHit.company_id as string);
        return { companyId: channelHit.company_id as string, channelContacts: n, matchedBy: "channel", stubContactIds: [] };
      }
      // the campaign_send STUB itself — report it for the link step (the
      // caller attaches the company and marks enrichment not-needed)
      return { companyId: "", channelContacts: 0, matchedBy: "channel", stubContactIds: [channelHit.id as string] };
    }

    // ── the campaign/outreach recipient surface: the outreach row that
    // carries the channel as its target names the counterparty company
    for (const ch of [...emails, ...phoneDigits]) {
      const { data: ols } = await db
        .from("outreach_log")
        .select("counterparty_id, meta")
        .eq("tenant_id", tenantId)
        .limit(500);
      const hit = (ols ?? []).find((o) => {
        const meta = (o.meta ?? {}) as Record<string, unknown>;
        const to = String(meta.to ?? "").toLowerCase();
        const digits = to.replace(/[^\d]/g, "");
        return to && (to === ch.toLowerCase() || (digits.length >= 7 && (digits === ch || digits.endsWith(ch) || ch.endsWith(digits))));
      });
      if (hit?.counterparty_id) {
        const n = await channelContactCount(db, tenantId, hit.counterparty_id as string);
        return { companyId: hit.counterparty_id as string, channelContacts: n, matchedBy: "campaign_recipient", stubContactIds: [] };
      }
    }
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
): Promise<{ companyId: string; created: boolean; matchedBy: "company_imo" | "name" | null }> {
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
