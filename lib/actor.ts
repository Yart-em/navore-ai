/**
 * Who is acting, resolved two ways because the two are not the same thing.
 *
 * `auth.users` is whoever holds the token. `public.users` is this tenant's
 * ROSTER, populated only when an admin adds someone (`/api/admin`). A valid JWT
 * for a person not on the roster is entirely normal, and the two ids are used
 * differently:
 *
 *  - An FK column (`created_by`, `confirmed_by`, `retracted_by`) references
 *    `users(id)`, so writing a raw auth id there raises 23503 and takes the
 *    whole insert with it. That is a live regression risk the moment those
 *    columns start being written: before, they were always null and always safe.
 *  - An AUDIT entry is free-form jsonb and wants the truth — the person who
 *    acted, roster or not.
 *
 * So the caller gets both and picks. Never throws: an actor we cannot name is a
 * gap in the record, not a reason to refuse the work.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export interface Actor {
  /** The token holder. Right for an audit entry; NOT safe for an FK column. */
  authId: string | null;
  /** On this tenant's roster, so safe for a `users(id)` reference. */
  rosterId: string | null;
  /** Set when the actor could not be established, for the caller to surface. */
  reason: string | null;
}

export async function resolveActor(
  db: SupabaseClient,
  tenantId: string,
): Promise<Actor> {
  let authId: string | null = null;
  try {
    const { data } = await db.auth.getUser();
    authId = data.user?.id ?? null;
  } catch {
    // The caller has ALREADY passed `authenticateRead`, which verified the
    // token and distinguishes an outage (503) from a bad token (401). A failure
    // here is therefore an outage, and turning it into a 401 would tell the
    // desk its session is bad — the exact confusion read-auth documents and
    // refuses to create.
    return { authId: null, rosterId: null, reason: "auth service unreachable — actor not recorded" };
  }
  if (!authId) {
    return { authId: null, rosterId: null, reason: "actor could not be established" };
  }

  const { data: rosterRow, error } = await db
    .from("users").select("id").eq("id", authId).eq("tenant_id", tenantId).maybeSingle();
  if (error) {
    return { authId, rosterId: null, reason: "roster lookup failed — actor recorded by id only" };
  }
  return {
    authId,
    rosterId: rosterRow ? authId : null,
    reason: rosterRow ? null : "actor is not on this tenant's roster — recorded by id only",
  };
}
