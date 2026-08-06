/**
 * X42.18(c) companion — a single ops_incidents row, written from anywhere.
 *
 * The anomalies route's detector cycle is the only OTHER writer; it folds its
 * own event stream by incident_key. Direct writers use a detector name the
 * cycle does NOT own (e.g. `copilot_turn_degraded`, never `copilot_degraded`)
 * so the two never fight over one row's count: the cycle's rate detector
 * keeps the >30%-daily paging, and these rows give the single degrade its
 * immediate, explicable presence.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export async function recordOpsIncident(
  db: SupabaseClient,
  e: {
    detector: string;
    subject: string;
    severity: 1 | 2 | 3;
    title: string;
    note: string;
    facts?: Record<string, unknown>;
  },
): Promise<void> {
  const now = new Date().toISOString();
  const incident_key = `${e.detector}:${e.subject}`;
  const { data: existing, error: readErr } = await db
    .from("ops_incidents")
    .select("incident_key, count, facts, first_seen")
    .eq("incident_key", incident_key)
    .is("resolved_at", null)
    .maybeSingle();
  if (readErr) throw new Error(`ops incident read: ${readErr.message}`);
  const { error } = await db.from("ops_incidents").upsert({
    incident_key,
    detector: e.detector,
    subject: e.subject,
    kind: "operational",
    severity: e.severity,
    // paging stays with the detector cycle's paging set — a direct write
    // informs, the rate detector alarms
    pages: false,
    title: e.title,
    note: e.note,
    facts: { ...((existing?.facts as Record<string, unknown> | null) ?? {}), ...e.facts },
    source_refs: [],
    first_seen: (existing?.first_seen as string | undefined) ?? now,
    last_seen: now,
    count: ((existing?.count as number | undefined) ?? 0) + 1,
    // a resolved incident with this key RE-OPENS (the route's own convention:
    // a flapping fault that inherited its ack would never be seen again)
    acked_by: null,
    acked_at: null,
    resolved_at: null,
    updated_at: now,
  }, { onConflict: "incident_key" });
  if (error) throw new Error(`ops incident write: ${error.message}`);
}
