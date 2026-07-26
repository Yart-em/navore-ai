/**
 * The embargo ladder (Market-Execution-SOW X1, the policy verbatim):
 *
 *   open tonnage / cargo stems / quotes  — immediate on corroboration
 *   firm negotiation data                — 3 hours from event time
 *   fixtures                             — 12 hours from fixture time
 *
 * Two rules carry the weight:
 *
 * 1. The clock runs from EVENT time (fixture concluded, firm offer sent),
 *    never ingestion time — a fixture heard 20h late has release_at in the
 *    past and releases immediately (X1.1). Delaying it further would punish
 *    the contributor for the inbox's latency and distort the ladder.
 *
 * 2. Release timestamps are rounded to 15-minute buckets (X1.2, the timing
 *    side-channel): "who heard it first" must not be reconstructable from
 *    released_at, or contributor anonymity leaks through the clock.
 *
 * Pure, exported, single — the eval golden set `market-embargo` scores THESE
 * functions, never a re-implementation.
 */

export type MarketDataClass = "tonnage" | "cargo" | "quote" | "nego" | "fixture";

export const EMBARGO_HOURS: Record<MarketDataClass, number> = {
  tonnage: 0,
  cargo: 0,
  quote: 0,
  nego: 3,
  fixture: 12,
};

export const RELEASE_BUCKET_MINUTES = 15;

/**
 * When a datum becomes releasable: event time + its class's embargo.
 * `eventTime` is when the thing HAPPENED (fixture concluded, offer sent,
 * position heard), not when we ingested it.
 */
export function releaseAt(dataClass: MarketDataClass, eventTime: Date): Date {
  return new Date(eventTime.getTime() + EMBARGO_HOURS[dataClass] * 3_600_000);
}

/** A row releases when now >= releaseAt. Late-heard rows are due at once. */
export function isReleaseDue(dataClass: MarketDataClass, eventTime: Date, now: Date): boolean {
  return now.getTime() >= releaseAt(dataClass, eventTime).getTime();
}

/**
 * Floor a timestamp to its 15-minute bucket. The release worker stamps THIS,
 * never the raw clock — two contributors hearing the same fixture minutes
 * apart must produce indistinguishable release times.
 */
export function releaseBucket(now: Date): Date {
  const ms = now.getTime();
  const bucketMs = RELEASE_BUCKET_MINUTES * 60_000;
  return new Date(Math.floor(ms / bucketMs) * bucketMs);
}
