/**
 * Contributor anonymity — the ONLY secrecy the market plane retains
 * (Market-Execution-SOW X0/X1.2): no desk can ever tell which other desk
 * contributed a datum. Content (vessel, cargo, rate) is deliberately NOT
 * hidden — that is the pivot. What must never survive into a market_* row:
 *
 *   - tenant / desk / user identifiers of the contributor,
 *   - sender addresses / handles (the inbox identity that heard it),
 *   - message verbatim and message/thread/raw references (they resolve back
 *     into the contributor's private plane),
 *   - contributor hashes and evidence ids (both live ONLY in the
 *     market_contributions side table, which tenants cannot read).
 *
 * Per-desk vocabulary quirks that fingerprint a desk are the eval harness's
 * needle set (the three-view leak scan, repointed); this assertion is the
 * write-side guard: it THROWS if a contributor identifier survives into an
 * outbound market payload, at any depth. The failure it catches is silent at
 * write time and irreversible at read time.
 */

const CONTRIBUTOR_KEYS = new Set([
  "tenant_id",
  "desk_id",
  "user_id",
  "created_by",
  "contributor_hash",
  "sender",
  "sender_email",
  "sender_handle",
  "handle",
  "message_id",
  "source_message_id",
  "thread_id",
  "thread_ref",
  "raw_ref",
  "evidence_id",
  "source_evidence_id",
]);

export function assertNoContributorFields(payload: unknown, path = "market_row"): void {
  if (payload === null || typeof payload !== "object") return;
  if (Array.isArray(payload)) {
    payload.forEach((v, i) => assertNoContributorFields(v, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    if (CONTRIBUTOR_KEYS.has(k.toLowerCase())) {
      throw new Error(
        `contributor-anonymity violation: "${path}.${k}" identifies a contributing desk. ` +
          `Contributor identifiers live only in market_contributions (service-role), never in a tenant-readable row.`,
      );
    }
    assertNoContributorFields(v, `${path}.${k}`);
  }
}

/**
 * Cargo accounts are shown as a CLASS until a fixture releases the name
 * (X1.4) — mirroring the physical market, where fixture reports circulate
 * with names and live orders often don't. `unknown` is the honest default:
 * never guess an account's class from its name.
 */
export type AccountClass = "trader" | "major" | "operator" | "unknown";

export function accountClass(companyType: string | null | undefined): AccountClass {
  const t = (companyType ?? "").toLowerCase().trim();
  if (t === "trader" || t === "trading house") return "trader";
  if (t === "major" || t === "oil major" || t === "miner") return "major";
  if (t === "operator" || t === "ship operator" || t === "owner-operator") return "operator";
  return "unknown";
}
