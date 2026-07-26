import { supabaseAdmin } from "@/lib/supabase-admin";

/**
 * Desk attribution for service-role writes (HANDOFF 2026-07-26, migration 0030).
 *
 * The engine/API write routes are secret-gated machine endpoints: the only
 * identity in the request is tenant_id, so a desk can only arrive as an
 * explicit body field from a caller that resolved the acting user's desk
 * upstream (the F12 thread surface). This is the ONE place that value is
 * validated: the desk must belong to the same tenant, else the write goes in
 * UNATTRIBUTED (null) — never trusted, never guessed. A wrong desk_id is
 * worse than none: Layer 1 would quote a sibling desk's position back to it
 * as its own, which is the exact leak the visibility model exists to prevent.
 *
 * A DB error here THROWS: silently falling back to null on an error would
 * make attribution flakiness invisible.
 */
export async function resolveStampDeskId(
  db: ReturnType<typeof supabaseAdmin>,
  tenantId: string,
  deskId: string | null | undefined,
): Promise<string | null> {
  if (!deskId) return null;
  const { data, error } = await db
    .from("desks")
    .select("id")
    .eq("id", deskId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error) throw new Error(`desk attribution check failed: ${error.message}`);
  return data?.id ?? null;
}
