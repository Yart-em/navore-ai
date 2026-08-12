/**
 * X39 — company identity. Vessels have identity discipline (imo keys, the
 * X35 ladder, fix #15's DWT band); until now an operator was a raw string
 * compared by name at every use site, and every attribution failure of the
 * campaign weeks was that asymmetry in different clothes: the Kamer-"marine"
 * token join, Cuneyd under the wrong entity of one group, a four-year-stale
 * registry record read as current, and a literal TAB breaking a join
 * silently.
 *
 * The rules here mirror the vessel doctrine exactly:
 *   - one key ladder, one normalizer, everywhere (X39.1/X39.6);
 *   - fuzzy name similarity is only ever a CANDIDATE GENERATOR for the merge
 *     queue, never a join condition (fix #15, applied to firms);
 *   - first-person versus third-party is the entire game for commercial
 *     operatorship (X39.9): "WE have her" in the counterparty's own voice is
 *     inventory; anyone else circulating her is a broker, however often they
 *     repeat it.
 */

/* ── X39.6 — the one normalizer ── */

const LEGAL_FORMS = new Set([
  "ltd", "limited", "llc", "inc", "gmbh", "sarl", "sa", "spa", "bv", "b.v",
  "as", "a.s", "co", "company", "corp", "corporation", "denizcilik", "shipping",
  "deniz", "sanayi", "ticaret", "ve", "ve ticaret", "sirketi", "ltdsti", "sro",
  "ooo", "pte", "pty", "ab", "oy", "sia", "ou", "kft", "doo", "d.o.o", "srl",
]);

/** X39.6 — trim ALL whitespace including tabs, NFKD, lowercase, legal-form
 *  stopwords stripped, whitespace collapsed. A literal TAB inside an op
 *  string broke joins silently once; never again.
 *  Diacritics fold: NFKD + combining-mark strip, plus Turkish dotless ı → i
 *  (no NFKD decomposition exists for it). Encoding variants of ONE name join
 *  ("ÇARKIOĞLU" = "Carkiroglu"); genuinely different romanizations
 *  (Carkiroglu vs Cakiroglu) stay distinct — those go to the merge queue,
 *  never to a silent join. */
export function normalizeCompanyName(raw: string): string {
  const nfkd = raw
    .normalize("NFKD")
    .replace(/\p{M}/gu, "") // strip combining marks — diacritic folding
    .replace(/ı/g, "i"); // dotless ı has no decomposition; fold it too
  const cleaned = nfkd
    .replace(/\s+/g, " ") // tabs included — ALL whitespace, not just spaces
    .trim()
    .toLowerCase();
  const words = cleaned.split(" ").filter((w) => !LEGAL_FORMS.has(w.replace(/[.,]/g, "")));
  return words.join(" ");
}

/**
 * X46.5 defect 3 — a domain is not a company NAME. Rows created from a
 * domain with no resolved name ("gmzhellas.com" as `name`) poison the book
 * twice: the name rung can never match them to their spelled-out twin, and
 * the domain string drags classification with it. A domain-only creation
 * writes name = null + domain, never name = domain.
 */
export function looksLikeDomain(name: string): boolean {
  const t = name.trim().toLowerCase();
  if (!t || /\s/.test(t)) return false;
  return /^(www\.)?[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(t);
}

/* ── X39.1 — the companyKey ladder ── */

export type CompanyKey =
  | { kind: "co:imo"; value: string }
  | { kind: "co:domain"; value: string }
  | { kind: "co:name"; value: string }
  | { kind: "skipped_no_key"; value: null };

/**
 * Rung 1 co:imo (the company's own IMO — identity by construction) → rung 2
 * co:domain (mail traffic proves it; survives renames) → rung 3
 * co:name:<normalized>:<country> — a CLAIM, not an identity. No rung
 * reachable → skipped_no_key, loud, merge queue. Fuzzy similarity never
 * builds a key.
 */
export function companyKey(input: {
  company_imo?: number | null;
  domain?: string | null;
  name?: string | null;
  country?: string | null;
}): CompanyKey {
  if (input.company_imo != null && input.company_imo > 0) {
    return { kind: "co:imo", value: `co:imo:${input.company_imo}` };
  }
  const domain = input.domain?.trim().toLowerCase();
  if (domain) return { kind: "co:domain", value: `co:domain:${domain}` };
  const name = input.name ? normalizeCompanyName(input.name) : "";
  const country = input.country?.trim().toUpperCase();
  if (name && country) return { kind: "co:name", value: `co:name:${name}:${country}` };
  return { kind: "skipped_no_key", value: null };
}

/* ── X39.2 — the source tiers ── */

export const SOURCE_TIERS = [
  "counterparty_said",   // their OWN message about their OWN ship — strongest
  "market_corroborated", // N independent voices after common-root dedup
  "registry",            // vendor ownership record — as_of = VENDOR modified_at
  "web_resolution",      // Perplexity lane
] as const;
export type SourceTier = (typeof SOURCE_TIERS)[number];

export function tierRank(tier: string | null | undefined): number {
  const i = (SOURCE_TIERS as readonly string[]).indexOf(tier ?? "");
  return i === -1 ? SOURCE_TIERS.length : i; // unknown sorts LAST
}

/* ── X39.9.1 — first-person versus third-party ── */

/**
 * First-person versus third-party is the entire game. "WE have BMI EMPEROR
 * opening Constantza 3/6 Aug" in the counterparty's OWN outbound is
 * first-person inventory — `commercial_operator`. A third party circulating
 * her position proves only that THEY can offer her — `brokers`, however
 * often repeated. Identical sentence shapes, different claims.
 *
 * firstPerson = the evidence's speaker IS the counterparty the link points
 * at (the desk's inbound from them = their own voice). Third-party
 * operatorship claims are downgraded to brokers with the reason named.
 */
export function relationForClaim(input: {
  firstPerson: boolean;
  claimKind: "ownership_offer" | "vessel_mention";
}): { relation: string; note: string } {
  if (input.claimKind === "ownership_offer") {
    return input.firstPerson
      ? { relation: "commercial_operator", note: "first-person inventory in the counterparty's own voice" }
      : { relation: "brokers", note: "third-party circulation — can offer, never operatorship" };
  }
  return { relation: "mentioned", note: "a ship named in passing — context, not inventory" };
}

/* ── X39.9.5 — churn: supersede or dispute ── */

/**
 * Commercial operation churns. A newer first-person claim by a different
 * party supersedes rather than conflicts; two parties both claiming her
 * first-person INSIDE the decay window is `disputed` — both kept, outbound
 * routed to the most recent first-person claimant, never silently merged.
 */
export function churnDecision(input: {
  existing: { contact_id: string; last_seen_at: string; relation: string } | null;
  incoming: { contact_id: string; seen_at: string; firstPerson: boolean };
  decayDays?: number;
}): { action: "write" | "supersede" | "dispute" | "ignore"; note: string } {
  const decayMs = (input.decayDays ?? 90) * 86_400_000;
  const ex = input.existing;
  if (!ex) return { action: "write", note: "no prior claim" };
  if (ex.contact_id === input.incoming.contact_id) {
    return { action: "write", note: "same claimant — the living refresh" };
  }
  if (!input.incoming.firstPerson) {
    return { action: "ignore", note: "third-party circulation does not move a first-person claim" };
  }
  const ageMs = Date.parse(input.incoming.seen_at) - Date.parse(ex.last_seen_at);
  if (ageMs > decayMs) {
    return { action: "supersede", note: "the prior claim aged out of the decay window — the newer first-person voice owns the present" };
  }
  return {
    action: "dispute",
    note: "two first-person claimants inside the decay window — both kept, flagged disputed, outbound to the most recent",
  };
}
