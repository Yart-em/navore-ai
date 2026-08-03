/**
 * CRM contact import (SOW F13): CSV → dedupe into the contact graph.
 *
 * Imported contacts land UNCONFIRMED and sanctions-UNSCREENED: the F5
 * guardrails block any outreach until a human confirms and screening clears.
 * An import is data, not permission.
 */

export interface CsvContact {
  name: string;
  company: string;
  email: string;
  phone: string;
  role: string;
  /** X24.6: the supplier's own deliverability mark when the CSV carries one —
   *  "undeliverable" rows die at the gate (the live file: 9 of 203) */
  email_status?: "deliverable" | "undeliverable" | "unknown";
}

/** Minimal robust CSV: quoted fields, embedded commas/newlines, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

export const normEmail = (s: string): string => s.trim().toLowerCase();
export const normPhone = (s: string): string => s.replace(/[^\d+]/g, "").replace(/^00/, "+");
// X39.6: company strings normalize through lib/companies/identity's
// normalizeCompanyName — the one normalizer. The local normName that used to
// live here lowercased ASCII only and MANGLED Turkish diacritics ("Çarkiroğlu"
// → "arkiro lu"); it died with X39.

/** Header-tolerant row mapping: name/company/email/phone/role columns by name or position. */
export function rowsToContacts(rows: string[][]): CsvContact[] {
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (want: string[], fallback: number) => {
    const i = header.findIndex((h) => want.some((w) => h.includes(w)));
    return i >= 0 ? i : fallback;
  };
  const cName = idx(["name", "contact"], 0);
  const cCompany = idx(["company", "org", "firm"], 1);
  const cEmail = idx(["email", "mail"], 2);
  const cPhone = idx(["phone", "tel", "mobile", "wa", "whatsapp"], 3);
  const cRole = idx(["role", "title", "position"], 4);
  const cEmailStatus = idx(["email_status", "email status", "deliverable", "status"], -1);
  const emailStatus = (v: string | undefined): CsvContact["email_status"] => {
    const t = (v ?? "").trim().toLowerCase();
    if (t === "undeliverable" || t === "dead" || t === "bounced") return "undeliverable";
    if (t === "deliverable" || t === "ok" || t === "valid") return "deliverable";
    return undefined;
  };
  return rows.slice(1).map((r) => ({
    name: (r[cName] ?? "").trim(),
    company: (r[cCompany] ?? "").trim(),
    email: normEmail(r[cEmail] ?? ""),
    phone: normPhone(r[cPhone] ?? ""),
    role: (r[cRole] ?? "").trim(),
    ...(cEmailStatus >= 0 ? { email_status: emailStatus(r[cEmailStatus]) } : {}),
  })).filter((c) => c.name || c.email || c.phone);
}

export interface DedupeDecision {
  action: "insert" | "merge";
  contact: CsvContact;
  existing_id?: string;
  reason: string;
}

/** Match an import row against existing contacts by normalized email/phone.
 *  Existing channel entries may be legacy strings OR the X24.1 typed shape —
 *  normalize first (round-1 CRITICAL: .trim() on a typed entry crashed every
 *  re-import). */
export function dedupeContact(
  c: CsvContact,
  existing: { id: string; name: string | null; channel_ids: { email?: (string | { v: string })[]; wa?: (string | { v: string })[]; tg?: unknown[] } }[],
): DedupeDecision {
  const cEmail = normEmail(c.email);
  const cPhone = normPhone(c.phone);
  const value = (e: string | { v: string }): string => (typeof e === "string" ? e : e.v);
  for (const e of existing) {
    const emails = (e.channel_ids?.email ?? []).map((x) => normEmail(value(x)));
    const phones = (e.channel_ids?.wa ?? []).map((x) => normPhone(value(x)));
    if (cEmail && emails.includes(cEmail)) {
      return { action: "merge", contact: c, existing_id: e.id, reason: `email ${cEmail} already on ${e.name ?? e.id}` };
    }
    if (cPhone && phones.includes(cPhone)) {
      return { action: "merge", contact: c, existing_id: e.id, reason: `phone ${cPhone} already on ${e.name ?? e.id}` };
    }
  }
  return { action: "insert", contact: c, reason: "new contact" };
}
