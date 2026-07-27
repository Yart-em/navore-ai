/**
 * terms_headline redaction (X8.1 — the agreement's "commissions always
 * stripped" / "counterparty names never leave" claims, round-5 CRITICAL).
 *
 * `fixtures.terms.text` is unconstrained LLM free text (detect-fixtures'
 * `terms_text`, no cap, no redaction). The private plane keeps it verbatim —
 * it is the desk's own data in their own tenant. The LEAK is exactly one
 * channel: `release.ts` copying it into `market_fixtures.terms_headline`,
 * which every participating tenant reads. This module is the wall. It runs at
 * release time, never at ingest, so own-firm views lose nothing.
 *
 * Method: split the line into clauses (`,` / `;`), DROP any clause that names
 * money-between-parties or a beneficiary, token-replace emails and phone
 * numbers, cap the result. Anything uncertain fails CLOSED — a headline that
 * survives partial redaction is still a leak, so a line whose every clause is
 * toxic returns null, and that is the correct outcome (the structured fields
 * — rate, ports, laycan — carry the trade; the headline is colour).
 *
 * Honest boundary, in the agreement's own spirit of not claiming what isn't
 * verified: this catches commissions in every common notation, beneficiary
 * clauses (acct / a/c / c/o / "for account of"), colon-led naming
 * ("chrtrs: X"), emails and international-format phones. It CANNOT catch a
 * party name written with no marker at all ("Cargill at 12.50"). No
 * deterministic code can; that residual risk is what the P&C escape hatch is
 * for, and it is why this file's tests pin false-positive rates as hard as
 * catches.
 */

export interface RedactionResult {
  /** null when nothing safe survives — fail closed, never partially toxic. */
  text: string | null;
  /** categories that fired, in order — for tests and the audit trail. */
  redacted: string[];
}

/** Hard cap: the field was unconstrained before; a headline is a line, not a paragraph. */
export const HEADLINE_MAX_CHARS = 240;

/** commission family — money between parties, in all the notations desks use. */
const RE_COMMISSION = /\b(?:ttl\.?\s*comm|add?\.?\s*comm|adcom|commission|brokerage|comm)\b/i;
/** beneficiary clauses — the party name IS the clause's content. */
const RE_BENEFICIARY = /\b(?:acct\.?|a\/c|account(?:\s+of)?|for\s+(?:the\s+)?account(?:\s+of)?|c\/o|care\s+of)\b/i;
/** colon-led naming: "chrtrs: Glencore", "owners: Oldendorff" — but never
 *  "charterers option" (molco), which is a commercial term, not a name. */
const RE_NAMING = /\b(?:charterers?|chrtrs?|owners?|ownrs?|principals?)\s*[:=]/i;

const RE_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** international-format phone (+ then digits/separators, ≥7 digits) — a
 *  leading "+" is what keeps dates ("01/08/2026") and rates out of scope. */
const RE_PHONE = /\+[\d\s()./-]{6,}\d/g;
/** keyword-led phone without a plus: "tel: 22 555 1234". */
const RE_PHONE_KW = /\b(?:tel|phone|mob|mobile)\s*[.:]?\s*\+?[\d\s().-]{7,}\d/gi;

const REDACTED_TOKEN = "[redacted]";

/** Truncate at a word boundary with an ellipsis; never mid-token. */
function cap(text: string): string {
  if (text.length <= HEADLINE_MAX_CHARS) return text;
  const cut = text.slice(0, HEADLINE_MAX_CHARS - 1);
  const atSpace = cut.lastIndexOf(" ");
  return (atSpace > HEADLINE_MAX_CHARS / 2 ? cut.slice(0, atSpace) : cut) + "…";
}

export function redactTermsHeadline(raw: string | null | undefined): RedactionResult {
  if (raw == null) return { text: null, redacted: [] };
  const redacted: string[] = [];
  const kept: string[] = [];

  for (const clause0 of raw.split(/[,;]/)) {
    const clause = clause0.trim();
    if (!clause) continue;
    if (RE_COMMISSION.test(clause)) { redacted.push("commission"); continue; }
    if (RE_BENEFICIARY.test(clause)) { redacted.push("beneficiary"); continue; }
    if (RE_NAMING.test(clause)) { redacted.push("party-name"); continue; }

    let cleaned = clause;
    if (RE_EMAIL.test(cleaned)) { redacted.push("email"); cleaned = cleaned.replace(RE_EMAIL, REDACTED_TOKEN); }
    if (RE_PHONE.test(cleaned)) { redacted.push("phone"); cleaned = cleaned.replace(RE_PHONE, REDACTED_TOKEN); }
    if (RE_PHONE_KW.test(cleaned)) {
      if (!redacted.includes("phone")) redacted.push("phone");
      cleaned = cleaned.replace(RE_PHONE_KW, REDACTED_TOKEN);
    }
    // a clause that is nothing but redaction debris is dropped, not shown
    const debris = cleaned.split(REDACTED_TOKEN).join("").replace(/[\s.,;:/+\-()]/g, "");
    if (cleaned.includes(REDACTED_TOKEN) && debris.length === 0) continue;
    kept.push(cleaned.replace(/\s{2,}/g, " ").trim());
  }

  if (kept.length === 0) return { text: null, redacted };
  return { text: cap(kept.join(", ")), redacted };
}
