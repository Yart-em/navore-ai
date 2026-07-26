/**
 * Desk & user admin (SOW F13): invite/roles + the desk-level visibility
 * boundary. Desks inside one firm often compete — the boundary is a feature,
 * not an exception. The roster is deterministic; enforcement lives in RLS.
 */

export const ROLES = ["owner", "member", "analyst"] as const;
export type Role = (typeof ROLES)[number];

export function isRole(x: unknown): x is Role {
  return typeof x === "string" && (ROLES as readonly string[]).includes(x);
}

/**
 * The desk boundary: an actor sees a resource when (a) they own the tenant's
 * admin (owner role sees all desks), or (b) the resource is on their desk.
 * Sensitive records (outreach, negotiations) are desk-scoped; reference data
 * is tenant-scoped.
 */
export function canAccessDeskResource(actor: { role: Role; desk_id: string | null }, resourceDeskId: string | null): boolean {
  if (actor.role === "owner") return true;
  if (resourceDeskId == null) return true; // tenant-shared records
  return actor.desk_id === resourceDeskId;
}

/** What a role may do to the roster itself. */
export function canManageRoster(actor: { role: Role }): boolean {
  return actor.role === "owner";
}

/** Out role vocabulary for invites: an owner may only ever assign these. */
export function assignableRoles(actor: { role: Role }): Role[] {
  return actor.role === "owner" ? ["owner", "member", "analyst"] : [];
}
