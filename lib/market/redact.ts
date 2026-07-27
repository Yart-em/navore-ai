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

/** commission family — money between parties, in all the notations desks use,
 *  including plural ("ttl comms 3.75") and the common misspelling ("commision"). */
const RE_COMMISSION = /\b(?:ttl\.?\s*comms?|add?\.?\s*comms?|adcoms?|comm?iss?ions?|brokerage|comms?)\b/i;
/** beneficiary MARKER — matched case-insensitively, but the clause only drops
 *  when what follows looks like a party name (see isBeneficiaryClause below):
 *  "account of weather" and "stevedores take care of cargo" are legitimate
 *  commercial English, not beneficiaries. */
const RE_BENEFICIARY_MARKER = /\b(?:acct\.?s?|a\/c|account(?:\s+of)?|for\s+(?:the\s+)?account(?:\s+of)?|c\/o|care\s+of)(?=\s|$)/i;
/** colon-led naming: "chrtrs: Glencore", "owners: Oldendorff" — but never
 *  "charterers option" (molco), which is a commercial term, not a name. */
const RE_NAMING = /\b(?:charterers?|chrtrs?|owners?|ownrs?|principals?)\s*[:=]/i;
/** a clause that is ONLY a marker, payload severed by punctuation:
 *  "acct, Cargill" — the marker drops, and the NEXT clause (the name) must
 *  drop with it, or the wall leaks exactly what it caught. */
const RE_BARE_MARKER = /^\s*(?:acct\.?s?|a\/c|account|for\s+account|c\/o|comm?issions?|comms?|address\s+comms?|brokerage|add?\.?\s*comms?|adcoms?)\s*[.:]?\s*$/i;

/** Marker + what follows. "acct Cargill" is a beneficiary; "account of
 *  weather" is not. All-caps telegraphic recaps ("ACCT CARGILL") always count. */
function isBeneficiaryClause(clause: string): boolean {
  const m = RE_BENEFICIARY_MARKER.exec(clause);
  if (!m) return false;
  const rest = clause.slice(m.index + m[0].length).trimStart();
  if (!rest) return true; // trailing bare marker — nothing follows, still toxic
  if (/^[A-Z0-9&]/.test(rest)) return true;            // capitalised/name-like payload
  return clause === clause.toUpperCase() && /[A-Z]/.test(clause); // ALL-CAPS recap
}

const RE_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** keyword-led phone, keyword consumed in the redaction: "tel: 22 555 1234" →
 *  "[redacted]". The number must START with a digit or + — the earlier form
 *  let the digit-class match pure whitespace runs, which was quadratic
 *  backtracking on unconstrained input (a cron stall, re-armed every tick). */
const RE_PHONE_KW = /\b(?:tel|phone|mob|mobile)\s*[.:]?\s*\+?\d[\d\s().-]{5,}\d/gi;
/** international-format phone (+ then digits/separators, ≥7 digits) — a
 *  leading "+" is what keeps dates ("01/08/2026") and rates out of scope. */
const RE_PHONE = /\+[\d\s()./-]{6,}\d/g;

const REDACTED_TOKEN = "[redacted]";

/** Hard cap. Cuts at a word boundary when a usable space exists in the first
 *  half of the window; otherwise cuts mid-token — a truncated word is ugly,
 *  an over-long field on the shared plane is worse. */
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
  let carryDrop = false; // a bare marker's payload is the NEXT clause

  for (const clause0 of raw.split(/[,;,，；、]/)) {
    const clause = clause0.trim();
    if (!clause) continue;
    if (carryDrop) { redacted.push("severed-payload"); carryDrop = false; continue; }
    if (RE_BARE_MARKER.test(clause)) { redacted.push("marker"); carryDrop = true; continue; }
    if (RE_COMMISSION.test(clause)) { redacted.push("commission"); continue; }
    if (isBeneficiaryClause(clause)) { redacted.push("beneficiary"); continue; }
    if (RE_NAMING.test(clause)) { redacted.push("party-name"); continue; }

    let cleaned = clause;
    if (RE_EMAIL.test(cleaned)) { redacted.push("email"); cleaned = cleaned.replace(RE_EMAIL, REDACTED_TOKEN); }
    if (RE_PHONE_KW.test(cleaned)) { redacted.push("phone"); cleaned = cleaned.replace(RE_PHONE_KW, REDACTED_TOKEN); }
    if (RE_PHONE.test(cleaned)) {
      if (!redacted.includes("phone")) redacted.push("phone");
      cleaned = cleaned.replace(RE_PHONE, REDACTED_TOKEN);
    }
    // a clause that is nothing but redaction debris is dropped, not shown
    const debris = cleaned.split(REDACTED_TOKEN).join("").replace(/[\s.,;:/+\-()]/g, "");
    if (cleaned.includes(REDACTED_TOKEN) && debris.length === 0) continue;
    kept.push(cleaned.replace(/\s{2,}/g, " ").trim());
  }

  if (kept.length === 0) return { text: null, redacted };
  return { text: cap(kept.join(", ")), redacted };
}
