/**
 * X46.5/X46.8 — company role precedence: what the company DOES outranks what
 * its contacts' titles suggest.
 *
 * The live data carries both the X29 vocabulary (shipowner / operator /
 * owners_broker / charterer / cargo_broker / trader / agent / snp_broker /
 * not_maritime) and the looser legacy spellings ("owner_operator" on the GMZ
 * rows). One ranking, used by the merge instrument (a role conflict unions to
 * the more specific reading, never a coin flip) and by the X29 resolve lane
 * (registry tonnage evidence vetoes a contact-title broker reading).
 */

/** Roles that say the company CONTROLS tonnage — registry-grade evidence. */
export const TONNAGE_ROLES = ["shipowner", "operator", "owner_operator"] as const;

/** The broker readings a contact mix can suggest — never allowed to outrank tonnage evidence. */
export const BROKER_ROLES = ["owners_broker", "cargo_broker", "snp_broker", "agent"] as const;

/**
 * Lower = more specific. Tonnage control first (a company that owns or
 * commercially manages hulls IS that, whatever its desks also do), then the
 * desk roles, then the single-desk S&P reading, then the null-equivalents.
 */
const SPECIFICITY: Record<string, number> = {
  shipowner: 0,
  owner_operator: 0,
  operator: 0,
  owners_broker: 1,
  charterer: 2,
  trader: 2,
  cargo_broker: 2,
  agent: 2,
  snp_broker: 3,
  not_maritime: 4,
};

export function roleSpecificity(role: string | null | undefined): number {
  if (role == null) return 5; // unset is the least specific reading of all
  return SPECIFICITY[role] ?? 3; // an unknown spelling ranks with single-desk readings — never above tonnage
}

/** The more specific of two role readings; ties keep the first (the survivor's). */
export function moreSpecificRole(a: string | null | undefined, b: string | null | undefined): string | null {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return roleSpecificity(a) <= roleSpecificity(b) ? a : b;
}
