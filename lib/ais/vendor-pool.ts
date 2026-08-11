/**
 * X42.33(l) + X42.34(S4) — THE shared vendor rate pool, AIMD. Datalastic
 * credits are UNLIMITED (Artem, 2026-08-07 — every credit-guard in the AIS
 * path is void), but the vendor's RATE is not: 600 req/min hard, and the
 * measured lessons apply to every upstream: 48 concurrent OpenRouter calls =
 * collapse (X42.31), five 429s inside 400 vendor calls = the ceiling is
 * CONCURRENCY, not count (X42.34). Unlimited credits ≠ unlimited
 * simultaneous calls.
 *
 * The pool is AIMD, like the LLM budget it mirrors: start 8, +1 per 20
 * consecutive successes capped at 12 (latency holding = headroom), halve on
 * the FIRST 429 seen, floor 2 — never a stall, always a back-off trace.
 * Every Datalastic call in the process passes vendorFetch.
 */
export const VENDOR_MAX_CONCURRENCY = 8; // the START — the pool adapts within [2, 12]
export const VENDOR_CEIL = 12;
export const VENDOR_FLOOR = 2;

let limit = VENDOR_MAX_CONCURRENCY;
let inFlight = 0;
let successStreak = 0;
let rateLimitedCount = 0;
const waiters: (() => void)[] = [];

/** How saturated the pool is right now — the ops heartbeat's window. */
export function vendorPoolSnapshot(): { limit: number; start: number; inFlight: number; waiting: number; totalRateLimited: number } {
  return { limit, start: VENDOR_MAX_CONCURRENCY, inFlight, waiting: waiters.length, totalRateLimited: rateLimitedCount };
}

/** A 429 was SEEN: multiplicative back-off on the first signal. */
export function vendorRateLimited(): void {
  rateLimitedCount++;
  limit = Math.max(VENDOR_FLOOR, Math.floor(limit / 2));
  successStreak = 0;
}

/** fetch() through the pool. The caller's AbortSignal/timeout rides init —
 *  and X46.1(e): a caller whose deadline fires WHILE QUEUED rejects at the
 *  wait, never starts a paid call after its invoker is dead (the 12:05 price
 *  died inside a budgeted statics stage under sweep contention — the waiter
 *  outlived its own invocation). */
export async function vendorFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const signal = init?.signal ?? null;
  if (inFlight >= limit) {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(new Error("vendor pool: aborted before a slot ever opened")); return; }
      const waiter = { wake: () => { cleanup(); resolve(); } };
      const onAbort = () => {
        const ix = waiters.indexOf(waiter.wake);
        if (ix >= 0) waiters.splice(ix, 1); // never woken — the slot passes on
        cleanup();
        reject(new Error("vendor pool: caller's deadline fired while queued — the call never starts (X46.1e)"));
      };
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      waiters.push(waiter.wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  inFlight++;
  try {
    const res = await fetch(url, init);
    if (res.status === 429) vendorRateLimited();
    else if (res.ok) {
      successStreak++;
      if (successStreak >= 20 && limit < VENDOR_CEIL) { limit++; successStreak = 0; }
    }
    return res;
  } finally {
    inFlight--;
    const next = waiters.shift();
    if (next) next();
  }
}
