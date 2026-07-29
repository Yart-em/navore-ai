import type { SupabaseClient } from "@supabase/supabase-js";
import { appendAuditLog } from "@/lib/audit";

/**
 * X11.4 auth_anomaly — the rejection ledger. Secret-gated routes reject with
 * 401 and, until now, told nobody: credential probing was invisible below the
 * function-log line. One call at the rejection point records it; the detector
 * (lib/ops/detect.ts) reads these entries per route.
 *
 * Deliberately lossy-free: a failed audit write must NEVER turn a rejection
 * into an acceptance or a 500 — the caller returns 401 either way, and the
 * error goes to the console like every other audit-append failure.
 */
export async function recordAuthRejection(
  db: SupabaseClient,
  route: string,
  hint: string | null,
): Promise<void> {
  try {
    // the route rides the ACTOR column (the flows route's own convention —
    // audit_log has no action column), so the cockpit reads metadata columns
    // only and never touches tool_call (X11.1's content rule)
    await appendAuditLog(db, `auth:rejected:${route}`, { action: "auth:rejected", hint });
  } catch (e) {
    console.error(`[auth:rejected] audit append failed for ${route}`, e);
  }
}
