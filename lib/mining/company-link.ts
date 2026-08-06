/**
 * X42.10 second head — company materialization for mined senders
 * (copilot's resolve post-mortem, 2026-08-05): counterparty-resolve walks
 * COMPANIES, but mined senders sat as contacts with company_id NULL (811
 * email contacts measured live), so they never entered the candidate pool
 * and the sender-ilike history join had nothing to work with. This pass
 * derives a provisional company from the contact's email domain and links
 * it — continuous, idempotent, bounded per run (X30.3: a living view,
 * never a one-off harvest).
 *
 * Rules:
 *  - freemail/ISP domains yield NO company: a hotmail sender is a person,
 *    not an organisation, and a phantom company would poison the X29
 *    verdict (X28.1 keeps freemail SENDERS; it never makes them companies).
 *  - the provisional name is the domain itself, minus a leading mail-ish
 *    subdomain; perfection is not the point — candidacy and the history
 *    join are. Resolve (X29) writes the real verdict on the row.
 *  - find-or-create by (tenant, name), case-insensitive exact match with
 *    wildcard characters rejected outright (the NEW-7 lesson). A race may
 *    twin a company (companies.name has no unique key) — mergeable, named,
 *    never blocking the link.
 *  - the contact link is is-null guarded: a human's or an earlier writer's
 *    company_id is never overwritten.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/** Freemail/ISP domains — a mailbox provider is not a counterparty's company. */
const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "hotmail.com", "outlook.com", "live.com",
  "yahoo.com", "yahoo.co.uk", "icloud.com", "me.com", "aol.com",
  "proton.me", "protonmail.com", "gmx.com", "mail.ru", "yandex.com", "ya.ru",
  "ukr.net", "i.ua", "meta.ua", "ex.ua", "rambler.ru", "bk.ru", "list.ru",
]);

/** Mail-ish first labels — infrastructure, not the organisation. */
const MAIL_SUBDOMAINS = new Set(["mail", "webmail", "smtp", "imap", "pop", "pop3", "mx", "email", "www"]);

/** The provisional company key for an email address, or null. */
export function domainRoot(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 0) return null;
  let d = email.slice(at + 1).trim().toLowerCase();
  if (!d) return null;
  const labels = d.split(".").filter(Boolean);
  if (labels.length < 2) return null; // no TLD — not a routable org domain
  if (labels.length > 2 && MAIL_SUBDOMAINS.has(labels[0])) {
    d = labels.slice(1).join(".");
  }
  // ilike-wildcards and filter-grammar chars never become a company key
  // (NEW-7: `%` and `_` are ilike patterns; a fuzzy match links the wrong company).
  if (!/^[a-z0-9.-]+$/.test(d)) return null;
  if (FREEMAIL.has(d)) return null;
  return d;
}

export interface CompanyLinkStats {
  scanned: number;
  linked: number;
  companies_created: number;
  freemail_skipped: number;
  errors: string[];
}

export const COMPANY_LINK_CAP = 200; // companyless contacts per tenant per run — drains over hourly runs

export async function linkCompanylessContacts(
  db: SupabaseClient,
  tenantId: string,
  stats: CompanyLinkStats,
  opts: { limit?: number } = {},
): Promise<void> {
  const cap = opts.limit ?? COMPANY_LINK_CAP;
  const { data: contacts, error } = await db
    .from("contacts")
    .select("id, channel_ids")
    .eq("tenant_id", tenantId)
    .is("company_id", null)
    .order("id", { ascending: true })
    .limit(cap);
  if (error) throw new Error(`company-link scan: ${error.message}`);

  const companyByName = new Map<string, string>(); // this run's find-or-create cache
  for (const c of contacts ?? []) {
    stats.scanned++;
    const ids = (c.channel_ids ?? {}) as { email?: (string | { v: string })[] };
    const firstEmail = (ids.email ?? [])
      .map((e) => (typeof e === "string" ? e : e.v))
      .find((v) => typeof v === "string" && v.includes("@"));
    if (!firstEmail) continue; // a phone-only contact has no domain to derive from
    const root = domainRoot(firstEmail);
    if (!root) { stats.freemail_skipped++; continue; }

    let companyId = companyByName.get(root);
    if (!companyId) {
      const { data: existing, error: readErr } = await db
        .from("companies")
        .select("id")
        .eq("tenant_id", tenantId)
        .ilike("name", root) // case-insensitive EQUALITY — no wildcards (NEW-7)
        .maybeSingle();
      if (readErr) { stats.errors.push(`company read ${root}: ${readErr.message}`); continue; }
      if (existing) {
        companyId = existing.id as string;
      } else {
        const { data: created, error: insErr } = await db
          .from("companies")
          .insert({ tenant_id: tenantId, name: root, sanctions_status: "unknown" })
          .select("id")
          .single();
        if (insErr) { stats.errors.push(`company create ${root}: ${insErr.message}`); continue; }
        companyId = created.id as string;
        stats.companies_created++;
      }
      companyByName.set(root, companyId);
    }

    const { error: linkErr } = await db
      .from("contacts")
      .update({ company_id: companyId })
      .eq("id", c.id as string)
      .is("company_id", null); // never overwrite — a human's or earlier writer's link stands
    if (linkErr) { stats.errors.push(`link ${c.id}: ${linkErr.message}`); continue; }
    stats.linked++;
  }
}
