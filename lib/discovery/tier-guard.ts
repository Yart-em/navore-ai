/**
 * X39.1 tier discipline, as ONE pure decision (copilot's HIGHLAND A /
 * YALISSA triage, 2026-08-06): when the web loop resolves an operator for a
 * hull whose registry identity already exists, what may be written?
 *
 *   - the web's company_imo DIFFERS from the hull's registry company_imo →
 *     hard conflict: nothing is minted (HIGHLAND A's class — a competing
 *     entity from a web-tier name while the registry names another).
 *   - the web carries no company_imo and names a DIFFERENT company under
 *     the registry's IMO → name conflict: nothing is minted.
 *   - otherwise the write attaches UNDER the hard identity (web's IMO when
 *     present, else the registry's) — one entity, never a duplicate.
 *
 * The claim on a conflict is recorded disputed by the caller (audit +
 * response); this function only decides.
 */
import { normalizeCompanyName } from "@/lib/companies/identity";

export type TierDecision =
  | { action: "attach"; wantedImo: number | null }
  | { action: "conflict"; kind: "hard_imo" | "name"; registryName: string | null };

export function operatorTierDecision(input: {
  registryName: string | null;
  registryImo: number | null;
  webName: string;
  webImo: number | null;
}): TierDecision {
  const { registryImo, registryName, webImo, webName } = input;
  if (registryImo != null && webImo != null && webImo !== registryImo) {
    return { action: "conflict", kind: "hard_imo", registryName };
  }
  if (
    registryImo != null && webImo == null && registryName != null &&
    normalizeCompanyName(webName) !== normalizeCompanyName(registryName)
  ) {
    return { action: "conflict", kind: "name", registryName };
  }
  return { action: "attach", wantedImo: webImo ?? registryImo };
}
