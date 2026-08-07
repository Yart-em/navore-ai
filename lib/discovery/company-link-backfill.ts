/**
 * X42.33(s) — COMPANY-LINK BACKFILL FOR THE EXISTING BOOK.
 *
 * X42.15(d) prevented NEW stubs; nothing repaired the stock. The desk's best
 * lane — interbulkshipping.in, 2,294 messages — is a contact with company_id
 * null, the Cedar class at maximum scale. This is the repair pass: over
 * unlinked contacts ORDERED BY MESSAGE VOLUME, derive the company from the
 * email domain, link or create, and — above a traffic threshold — ASK the
 * desk about the ones that cannot link rather than staying silent.
 *
 * On X29.5 (the class/geo namesake guard): the guard exists because NAME
 * matching invents merges — "a same-name company in the WRONG class is a
 * namesake, not an answer". This pass therefore matches on DOMAIN ONLY and
 * never on name. A domain is an identity, not a resemblance, so the namesake
 * class cannot arise here; where the domain is ambiguous (two companies hold
 * it) the pass REFUSES and asks, which is the same doctrine applied to the
 * one case that can actually occur. Name-matching is deliberately absent.
 */
import { GENERIC_WEBMAIL, ISP_RELAY_BLOCKLIST } from "@/lib/contacts/quality";

/** Above this much traffic, an unlinkable stub is a desk question, not a shrug. */
export const ASK_THRESHOLD_MSGS = 50;

export interface BacklogRow {
  contact_id: string;
  contact_name: string | null;
  domains: string[];
  /** the DOMAIN's traffic — the lane's size (Interbulk: 2,294 over several people) */
  msgs: number;
  /** this ADDRESS's own traffic. On a shared domain the two diverge wildly,
   *  and only this one describes the person: every gmail.com contact carries
   *  gmail's aggregate in `msgs`, which would ask the desk about people who
   *  sent one message. */
  own_msgs?: number;
}

export interface CompanyRef {
  id: string;
  name: string;
}

export type LinkVerdict =
  | { action: "link"; company_id: string; domain: string; reason: string }
  | { action: "create"; domain: string; name: string; reason: string }
  | { action: "ask"; domain: string | null; question: string; reason: string }
  | { action: "skip"; reason: string };

/**
 * A real, company-bearing mail domain. Rejects:
 *  - non-domains: WhatsApp's `@lid` suffix is the largest "sender domain" in
 *    the corpus (7,389) and is not a domain at all — it has no dot;
 *  - generic webmail: a gmail address is a PERSON, not a company (and for
 *    this market a perfectly valid person — never a company derivation);
 *  - ISP relays: amosconnect/mailasail are the ship's satellite provider,
 *    never the owner.
 */
export function companyBearingDomain(domain: string | null | undefined): { ok: boolean; reason: string } {
  const d = (domain ?? "").trim().toLowerCase();
  if (!d) return { ok: false, reason: "no domain" };
  if (!d.includes(".")) return { ok: false, reason: `"${d}" is not a domain (no TLD) — the WhatsApp @lid class, never a company` };
  if (/\s/.test(d)) return { ok: false, reason: `"${d}" is malformed` };
  if (GENERIC_WEBMAIL.has(d)) return { ok: false, reason: `${d} is generic webmail — a person's address, not a company's (valid contact, no company derivable)` };
  if (ISP_RELAY_BLOCKLIST.has(d)) return { ok: false, reason: `${d} is a satellite/ISP relay — the ship's provider, never the owner` };
  return { ok: true, reason: `${d} is a company-bearing domain` };
}

/** "interbulkshipping.in" → "Interbulkshipping" — a placeholder name that is
 *  visibly derived, so a later real name fills it rather than competing. */
export function nameFromDomain(domain: string): string {
  const stem = domain.split(".")[0] ?? domain;
  return stem.replace(/[-_]+/g, " ").replace(/\b\w/g, (m) => m.toUpperCase()).trim();
}

/**
 * One contact's verdict. Pure — the worker supplies the domain→companies
 * index and applies the result.
 */
export function decideLink(
  row: BacklogRow,
  companiesByDomain: Map<string, CompanyRef[]>,
  opts: { askThreshold?: number } = {},
): LinkVerdict {
  const threshold = opts.askThreshold ?? ASK_THRESHOLD_MSGS;
  const usable: string[] = [];
  const rejected: string[] = [];
  for (const d of row.domains) {
    const v = companyBearingDomain(d);
    if (v.ok) usable.push(d.trim().toLowerCase());
    else rejected.push(v.reason);
  }

  if (!usable.length) {
    const why = rejected.length ? rejected.join("; ") : "the contact carries no email address";
    // The threshold is judged on the PERSON's own traffic here, never the
    // domain's. Every gmail.com contact shares gmail's aggregate, so ranking
    // this case on `msgs` would ask the desk about everyone who ever sent
    // from a freemail address — the ask surface has to stay worth reading.
    const personal = row.own_msgs ?? row.msgs;
    // the SILENCE the SOW names: a high-traffic stub that cannot link must
    // reach a human, because nothing else will ever repair it
    if (personal >= threshold) {
      return {
        action: "ask",
        domain: null,
        reason: why,
        question:
          `"${row.contact_name ?? "unnamed contact"}" sent ${personal.toLocaleString()} messages but no company can be derived from their address (${why}). ` +
          `Which company is this? — a lane this size should not sit unlinked (X42.33s)`,
      };
    }
    return { action: "skip", reason: `${why} — ${personal.toLocaleString()} messages from this address is below the ${threshold}-message ask threshold, left unlinked rather than guessed` };
  }

  // Domain identity, never name resemblance (X29.5). An UNAMBIGUOUS domain
  // is checked across all of them BEFORE any ambiguous one raises a question:
  // a contact holding [ambiguous.com, clean.com] has a perfectly good link
  // available, and asking the desk about it merely because that domain sorted
  // first would make the outcome depend on array order — the same
  // order-dependent guess the place resolver refuses to make.
  for (const d of usable) {
    const hits = companiesByDomain.get(d) ?? [];
    if (hits.length === 1) {
      return { action: "link", company_id: hits[0].id, domain: d, reason: `${d} → "${hits[0].name}" on the companies row's own domain — an identity, never a name resemblance (X29.5)` };
    }
  }
  for (const d of usable) {
    const hits = companiesByDomain.get(d) ?? [];
    if (hits.length > 1) {
      return {
        action: "ask",
        domain: d,
        reason: `${hits.length} companies hold ${d}`,
        question:
          `${d} is held by ${hits.length} company rows (${hits.slice(0, 4).map((h) => `"${h.name}"`).join(", ")}) — ` +
          `"${row.contact_name ?? "unnamed contact"}" (${row.msgs.toLocaleString()} messages) cannot be linked without choosing. ` +
          `Which is the real one, or should they be merged? (X42.33s)`,
      };
    }
  }

  const d = usable[0];
  return {
    action: "create",
    domain: d,
    name: nameFromDomain(d),
    reason: `${d} matches no company on file — created from the domain, keyed by it (X42.15a's domain persist, applied backwards to the stock)`,
  };
}

/** The companies index the verdict needs: domain → the rows holding it. */
export function indexByDomain(rows: { id: string; name: string; domain: string | null }[]): Map<string, CompanyRef[]> {
  const out = new Map<string, CompanyRef[]>();
  for (const r of rows) {
    const d = (r.domain ?? "").trim().toLowerCase();
    if (!d) continue;
    const list = out.get(d) ?? [];
    list.push({ id: r.id, name: r.name });
    out.set(d, list);
  }
  return out;
}
