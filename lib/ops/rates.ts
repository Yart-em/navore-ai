import type { RateWindow } from "@/lib/ops/detect";

/**
 * The two seams the anomaly route's rate detectors hang on, as PURE functions.
 *
 * They live here rather than in the route because a Next route file may only
 * export handlers — and because a seam that cannot be imported cannot be
 * tested, which is exactly how this one survived.
 */

/**
 * THE EXCLUSION JOIN, as a function, so it can be tested without a database.
 *
 * This one line — "drop every message whose evidence a desk marked private" —
 * is the join that turns two correct halves into a working filter, and it was
 * the single most dangerous line in the route: an adversarial review replaced
 * it with `const kept = messages;` and the entire suite stayed green, because
 * every test watching this route greps its source. A grep cannot tell "computes
 * a denylist" from "applies a denylist".
 *
 * Case-normalised: ids reach `messages` and `evidence` from route params,
 * PostgREST and worker payloads, and case must not decide whether a private
 * record is counted.
 */
export function excludePrivate<T extends { id: string }>(rows: T[], excludedIds: Set<string>): T[] {
  return rows.filter((r) => !excludedIds.has(r.id.toLowerCase()));
}

/**
 * Bucket messages into the spike window and its trailing baseline, per tenant.
 *
 * The denominator is messages that were actually SCREENED (`processed_at`), not
 * messages received — an unprocessed backlog is extract's problem, and counting
 * it would dilute the rate toward zero exactly when the queue backs up, which
 * is precisely when the detector needs to fire.
 */
export function quarantineWindows(
  kept: { id: string; tenant_id: string; received_at: string; processed_at: string | null; quarantined: boolean }[],
  windowStart: Date,
  windowHours = 6,
  baselineHours = 72,
): RateWindow[] {
  const out = new Map<string, RateWindow>();
  const blank = (tenantId: string): RateWindow => ({
    tenantId, windowHits: 0, windowTotal: 0, baselineHits: 0, baselineTotal: 0,
    windowHours: windowHours, baselineHours: baselineHours,
  });
  for (const m of kept) {
    if (!m.processed_at) continue;
    const w = out.get(m.tenant_id) ?? blank(m.tenant_id);
    if (new Date(m.received_at).getTime() >= windowStart.getTime()) {
      w.windowTotal++; if (m.quarantined) w.windowHits++;
    } else {
      w.baselineTotal++; if (m.quarantined) w.baselineHits++;
    }
    out.set(m.tenant_id, w);
  }
  return [...out.values()];
}

