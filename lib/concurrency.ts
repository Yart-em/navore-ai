/**
 * X38 — the latency doctrine's one primitive. Ten items in one call and ten
 * parallel calls cost the SAME tokens; wall-clock is the only cost that
 * scales with serialization, so serialization must be justified, never the
 * default.
 *
 * `pool` runs items with BOUNDED concurrency (R2): order-preserving results,
 * settled semantics (one item's failure never kills the batch — per-item
 * retries live one level up), and per-item latency metrics (R8 — "slow" must
 * be measurable: the heartbeat carries p50/p95 and observed concurrency, so
 * a lane running at concurrency 1 is an /ops anomaly, not a feeling).
 *
 * What this is NOT: a claim mechanism. R3's claim-by-status-update lives in
 * each lane (the outreach `sending` claim, vessel-find's alias claim) —
 * concurrent INVOCATIONS are made safe there, not here.
 */

export interface PoolMetrics {
  items: number;
  failed: number;
  /** the pool's actual peak in-flight count — concurrency 1 is an anomaly (R8) */
  observed_concurrency: number;
  p50_ms: number;
  p95_ms: number;
}

export interface PoolOutcome<R> {
  results: PromiseSettledResult<R>[];
  metrics: PoolMetrics;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

export async function pool<T, R>(
  items: readonly T[],
  size: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PoolOutcome<R>> {
  if (!(size >= 1)) throw new Error(`pool size must be ≥ 1, got ${size}`);
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  const durations: number[] = [];
  let failed = 0;
  let inFlight = 0;
  let observed = 0;
  let cursor = 0;

  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      inFlight++;
      if (inFlight > observed) observed = inFlight;
      const started = Date.now();
      try {
        results[i] = { status: "fulfilled", value: await fn(items[i], i) };
      } catch (reason) {
        failed++;
        results[i] = { status: "rejected", reason };
      } finally {
        durations.push(Date.now() - started);
        inFlight--;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(size, items.length) }, () => worker()));

  durations.sort((a, b) => a - b);
  return {
    results,
    metrics: {
      items: items.length,
      failed,
      observed_concurrency: observed,
      p50_ms: percentile(durations, 50),
      p95_ms: percentile(durations, 95),
    },
  };
}

/** Merge several pools' metrics into one stats line (a lane with a pool per
 *  stage reports the whole lane, never just one stage — R5). */
export function mergeMetrics(pools: PoolMetrics[]): PoolMetrics {
  const items = pools.reduce((s, p) => s + p.items, 0);
  const failed = pools.reduce((s, p) => s + p.failed, 0);
  return {
    items,
    failed,
    observed_concurrency: Math.max(0, ...pools.map((p) => p.observed_concurrency)),
    p50_ms: percentile(pools.map((p) => p.p50_ms).sort((a, b) => a - b), 50),
    p95_ms: percentile(pools.map((p) => p.p95_ms).sort((a, b) => a - b), 95),
  };
}
