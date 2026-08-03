/**
 * X40.11a / X40.12.3 — the deterministic enrichment gates. Cheaper, faster,
 * auditable, and already learned: CODE owns every failure class the desk has
 * already paid for, and a model that re-litigates these is waste. These run
 * BEFORE either model gate (X40.11f.4 — their verdicts ride in the models'
 * input), and before any vendor credit is spent.
 *
 * Every rule carries an id and a quotable reason. The verdict vocabulary:
 *   pass       — clean as far as the rules know (the models may still see more)
 *   reject     — a learned failure class; never spend on it
 *   quarantine — judgement needed beyond the rules (holds for the screen)
 * Field-level rejects (the linkedin/domain FIELD dies, the record survives)
 * ride `field_rejects` so the lane strips rather than drops.
 */
import { normalizeCompanyName } from "@/lib/companies/identity";

export interface QualityInput {
  name?: string | null;
  email?: string | null;
  linkedin_url?: string | null;
  title?: string | null;
  company_name?: string | null;
  company_domain?: string | null;
  /** provenance per field (X40.11a ii): a domain harvested from a third-party
   *  vessel listing is structurally the broker who circulated her */
  domain_source?: "company_site" | "ownership_record" | "vendor_returned" | "third_party_listing" | null;
  /** X40.11a i: a directory-sourced name with no profile is a coin flip on
   *  common surnames */
  name_source?: "company_site" | "registry" | "linkedin" | "directory" | null;
  /** the vendor's returned company identity (Lead Finder cases 9/10) */
  vendor_company_name?: string | null;
  vendor_company_industry?: string | null;
  /** the operator the lane asked about (the case-9 similarity floor) */
  requested_operator_name?: string | null;
  /** dry-cargo context — a tanker-only desk is the wrong division here */
  dry_cargo?: boolean;
  /** case 4: the gate re-fires after operator resolution and before outreach —
   *  a sanctioned principal reached only then (BATIS → RAHBARAN OMID DARYA) */
  sanctions_status?: string | null;
}

export interface QualityVerdict {
  verdict: "pass" | "reject" | "quarantine";
  reasons: string[];
  /** fields to strip while keeping the record (case 2's company-page
   *  linkedin; case 7's third-party domain) */
  field_rejects: string[];
  /** case 10: the domain drops to unverified, it is not rejected */
  demote_domain_unverified: boolean;
}

/** X40.11a — the ISP/relay blocklist. An address here is infrastructure,
 *  not a desk: Greek ISP, satellite telex relay, and their kin. NOTE the
 *  X28.1 doctrine does NOT apply to this lane: free-mail is never dropped
 *  from MINING (hotmail was the largest maritime sender), but a VENDOR-
 *  returned generic-webmail "desk" for a company is suspect provenance —
 *  quarantine for the screen, never an auto-pass. */
export const ISP_RELAY_BLOCKLIST = new Set([
  "otenet.gr", "amosconnect.com", "mailasail.com", "satcom-mail.com", "telus.net",
]);

export const GENERIC_WEBMAIL = new Set([
  "gmail.com", "yahoo.com", "yahoo.gr", "hotmail.com", "hotmail.gr", "outlook.com", "aol.com", "mail.ru", "yandex.ru", "icloud.com", "ukr.net", "i.ua",
]);

/** local-part function prefixes that are never a chartering desk — the
 *  SOW's classes (ir / manning / tec / hr / crewing + the X40.12.3 excluded
 *  functions). info@/office@ are NOT here on purpose: at a small owner they
 *  ARE the desk (the X24.6 import gate keeps them; the lanes must agree). */
const WRONG_FUNCTION_LOCAL = /^(ir|manning|crew|crewing|tec|technical|hr|jobs|careers|recruitment|accounts|finance|purchasing|procurement|it|ict)\b/i;

/** X40.12.3 — the role filter vocabularies */
const ROLE_KEEP = /\b(charter(?:ing|er)|commercial|operations?|post[- ]?fixture|fixture|freight|trading|trade|sale and purchase|s&p|sn p|projects?|business development|dry cargo|dry bulk|bulk)\b/i;
const ROLE_EXCLUDE = /\b(crewing|crew|technical|superintenden\w*|hse|qhse|it\b|ict|finance|financial|account\w*|hr\b|human resources|purchasing|procurement|legal|claims|insurance|docu\w*|admin|payroll|isps?|iso\b|dpa\b|marine\s+superintenden\w*)\b/i;
const TANKER_ONLY = /\btanker/i;
const DUAL_FLEET = /(dry|bulk|bulker)/i;

export interface RoleFilterResult {
  keep: boolean;
  reason: string;
}

/**
 * The role filter (X40.12.3): chartering / operations / commercial-dry /
 * freight trading / post-fixture only. Excluded: crewing, technical,
 * superintendency, HSE/QHSE, IT, finance, HR, purchasing — and tanker-ONLY
 * desks, with the case-11 caveat decided BEFORE the exclusion: a title
 * naming BOTH fleets passes ("Manager - commercial (dry bulk & tanker)" is
 * precisely the right call on a Supramax clinker order).
 */
export function roleFilter(title: string | null | undefined, opts: { dry_cargo?: boolean } = {}): RoleFilterResult {
  const t = (title ?? "").trim();
  if (!t) return { keep: true, reason: "no title — unfiltered, the later gates judge (never excluded on absence)" };
  const tanker = TANKER_ONLY.test(t);
  const dual = tanker && DUAL_FLEET.test(t);
  if ((opts.dry_cargo ?? true) && tanker && !dual) {
    return { keep: false, reason: `tanker-only desk on a dry-cargo lane ("${t}") — the wrong division (case 5)` };
  }
  if (dual) {
    return { keep: true, reason: `dual-fleet title ("${t}") — tanker AND dry: passes (case 11)` };
  }
  if (ROLE_EXCLUDE.test(t) && !ROLE_KEEP.test(t)) {
    return { keep: false, reason: `wrong function ("${t}") — not chartering/operations/commercial-dry` };
  }
  if (ROLE_KEEP.test(t)) return { keep: true, reason: `role-qualified ("${t}")` };
  // neither keep nor exclude vocabulary — a title the filter cannot read is
  // kept for the later gates with the uncertainty named, never silently dropped
  return { keep: true, reason: `unclassified title ("${t}") — kept for the adjudication gates, the filter claims nothing` };
}

/** case 9's similarity floor: the vendor's returned company_name must match
 *  the operator the lane asked about. Token Jaccard over the X39.6
 *  normalizer — "Changchun Shipping Pte" vs "Zhejiang Changchang Shipping"
 *  shares nothing but the stopword the normalizer already stripped. */
export function companyNameSimilarity(a: string, b: string): number {
  const ta = new Set(normalizeCompanyName(a).split(" ").filter(Boolean));
  const tb = new Set(normalizeCompanyName(b).split(" ").filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / (ta.size + tb.size - inter);
}

export const COMPANY_NAME_SIMILARITY_FLOOR = 0.5;
const MARITIME_INDUSTRY = /maritime|shipping|marine|ship|vessel|sea/i;

export function deterministicGate(input: QualityInput): QualityVerdict {
  const reasons: string[] = [];
  const fieldRejects: string[] = [];
  let verdict: QualityVerdict["verdict"] = "pass";
  let demote = false;
  const reject = (r: string) => { verdict = "reject"; reasons.push(r); };
  const quarantine = (r: string) => { if (verdict === "pass") verdict = "quarantine"; reasons.push(r); };

  const email = (input.email ?? "").trim().toLowerCase();
  const local = email.split("@")[0] ?? "";
  const domain = email.split("@")[1] ?? (input.company_domain ?? "").trim().toLowerCase();

  // R0 — the sanctions gate re-fires (case 4): a principal the discovery-time
  // screen never saw is caught HERE, after operator resolution, before outreach
  if (input.sanctions_status === "flagged") reject("R0 sanctions-flagged company — the gate re-fired after operator resolution (case 4)");

  // R1 — the masked address: k**@drylog.com is a privacy facade, not a desk
  if (local.includes("*")) reject("R1 masked address — the vendor's own mask, no deliverable desk behind it");

  // R2 — the single-token "name": not a person an enrichment vendor can key on
  const name = (input.name ?? "").trim();
  if (name && !/\s/.test(name)) reject(`R2 single-token "name" ("${name}") — not a person`);

  // R3 — ISP/relay blocklist; generic webmail from a vendor is quarantine
  if (ISP_RELAY_BLOCKLIST.has(domain)) reject(`R3 ISP/relay domain ${domain} — infrastructure, not a desk`);
  else if (GENERIC_WEBMAIL.has(domain) && email) quarantine(`R3 generic-webmail desk ${domain} from a vendor — suspect provenance (X28.1 governs mining, not this lane)`);

  // R4 — wrong-function mailbox (ir@/manning@/tec@/hr@/…)
  if (email && WRONG_FUNCTION_LOCAL.test(local)) reject(`R4 wrong-function mailbox (${local}@) — never a chartering desk`);

  // R4b — tanker-only address on a dry-cargo lane (case 5: the string
  // "chartering" scored it perfect on 3 Aug)
  if (email && (input.dry_cargo ?? true) && TANKER_ONLY.test(local) && !DUAL_FLEET.test(local)) {
    reject(`R4b tanker-only desk (${local}@) on a dry-cargo lane — the wrong division`);
  }

  // R5 — the role filter on the title (X40.12.3; case 11's dual-fleet passes)
  const rf = roleFilter(input.title, { dry_cargo: input.dry_cargo });
  if (!rf.keep) reject(`R5 ${rf.reason}`);

  // R6 — the no-anchor rule (X40.11a i): no LinkedIn person URL AND the name
  // is not sourced from the company's own site or a registry → a coin flip
  const hasLinkedIn = !!input.linkedin_url && /linkedin\.com\/in\//i.test(input.linkedin_url);
  const anchoredName = input.name_source === "company_site" || input.name_source === "registry";
  if (name && !hasLinkedIn && !anchoredName) {
    quarantine("R6 no anchor: no LinkedIn person URL and the name is not company-site/registry-sourced — a coin flip on common surnames (case 8)");
  }

  // R7 — the domain provenance rule (X40.11a ii): a domain harvested from a
  // third-party vessel listing is the broker who circulated her — reject the
  // FIELD, keep the record (submit_without_domain)
  if (input.company_domain && input.domain_source === "third_party_listing") {
    fieldRejects.push("company_domain");
    reasons.push(`R7 domain ${input.company_domain} harvested from a third-party vessel listing — structurally the broker, never the owner (case 7): the field dies, the record survives`);
  }

  // R8 — a linkedin.com/company/ URL carried as a PERSON's profile (case 2):
  // poisons the vendor match and spends a credit on nothing
  if (input.linkedin_url && /linkedin\.com\/company\//i.test(input.linkedin_url)) {
    fieldRejects.push("linkedin_url");
    reasons.push("R8 a company page carried as a person's profile — the field dies, the name keeps (case 2)");
  }

  // R9 — Lead Finder returned a DIFFERENT company (case 9): the returned
  // company_name must beat the similarity floor against the requested operator
  if (input.vendor_company_name && input.requested_operator_name) {
    const sim = companyNameSimilarity(input.vendor_company_name, input.requested_operator_name);
    if (sim < COMPANY_NAME_SIMILARITY_FLOOR) {
      reject(`R9 vendor returned "${input.vendor_company_name}" for "${input.requested_operator_name}" (similarity ${sim.toFixed(2)} < ${COMPANY_NAME_SIMILARITY_FLOOR}) — a different company on a plausible domain (case 9)`);
    }
  }

  // R10 — right name, wrong industry (case 10): for a shipowner, a
  // non-maritime industry demotes the domain to unverified
  if (input.vendor_company_industry && !MARITIME_INDUSTRY.test(input.vendor_company_industry)) {
    demote = true;
    reasons.push(`R10 vendor industry "${input.vendor_company_industry}" is non-maritime — the domain drops to unverified (case 10)`);
  }

  return { verdict, reasons, field_rejects: fieldRejects, demote_domain_unverified: demote };
}
