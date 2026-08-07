/**
 * X42.33(l) — THE shared vendor rate pool. Datalastic credits are UNLIMITED
 * (Artem, 2026-08-07 — every credit-guard in the AIS path is void), but the
 * vendor's RATE is not: 600 req/min hard, and the X42.31 measured lesson
 * (48 concurrent OpenRouter calls = total collapse) applies to every
 * upstream. Unlimited credits ≠ unlimited simultaneous calls.
 *
 * One named constant governs ALL Datalastic concurrency — sweep tiles,
 * statics-on-sight, re-polls, position polls, history. AIMD is optional;
 * the pool is mandatory. Every vendor call in the process passes vendorFetch.
 *
 * 8 concurrent × the observed 0.5–2 s/call ≈ 4–16 req/s bursts, comfortably
 * under the 10 req/s vendor ceiling with headroom for a second worker.
 */
export const VENDOR_MAX_CONCURRENCY = 8;

let inFlight = 0;
const waiters: (() => void)[] = [];

/** How saturated the pool is right now — the ops heartbeat's window. */
export function vendorPoolSnapshot(): { limit: number; inFlight: number; waiting: number } {
  return { limit: VENDOR_MAX_CONCURRENCY, inFlight, waiting: waiters.length };
}

/** fetch() through the pool. The caller's AbortSignal/timeout rides init. */
export async function vendorFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (inFlight >= VENDOR_MAX_CONCURRENCY) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  inFlight++;
  try {
    return await fetch(url, init);
  } finally {
    inFlight--;
    const next = waiters.shift();
    if (next) next();
  }
}
