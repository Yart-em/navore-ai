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
/** X50.4: the rate gate under the concurrency gate. The vendor's hard ceiling
 *  is 600 req/min PER KEY (cross-process — this pool is per-invocation, so the
 *  honest structural bound here is start-spacing, and the 429 cooldown is the
 *  cross-process signal). 100 ms between starts = 10 rps, the 600/min shape. */
export const VENDOR_MIN_INTERVAL_MS = 100;
/** Post-429 cooldown: Retry-After honored when the vendor sends it, else an
 *  exponential 1 s → 30 s cap. A cooldown holds NEW STARTS — the storm class
 *  (895 statics 429s on run cd6147f1, chunks degrading to 183 s) dies here. */
export const VENDOR_COOLDOWN_BASE_MS = 1_000;
export const VENDOR_COOLDOWN_CAP_MS = 30_000;

let limit = VENDOR_MAX_CONCURRENCY;
let inFlight = 0;
let successStreak = 0;
let rateLimitedCount = 0;
let nextStartAt = 0;       // the rate gate: starts are spaced, never bursty
let cooldownUntil = 0;     // the 429 gate: new starts hold until it lapses
let cooldownMs = VENDOR_COOLDOWN_BASE_MS;
const waiters: (() => void)[] = [];

/** test seam — the suite cannot afford real back-off sleeps */
let sleepImpl: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));
export function __setPoolSleepForTests(fn: typeof sleepImpl | null): void {
  sleepImpl = fn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
}

/** How saturated the pool is right now — the ops heartbeat's window. */
export function vendorPoolSnapshot(): { limit: number; start: number; inFlight: number; waiting: number; totalRateLimited: number; cooldownMs: number } {
  return { limit, start: VENDOR_MAX_CONCURRENCY, inFlight, waiting: waiters.length, totalRateLimited: rateLimitedCount, cooldownMs: Math.max(0, cooldownUntil - Date.now()) };
}

/** Retry-After (seconds or HTTP-date) / RateLimit-Reset (epoch s), in ms. */
export function retryAfterMs(headers: Headers): number | null {
  const ra = headers.get("retry-after");
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const when = Date.parse(ra);
    if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  }
  const reset = headers.get("ratelimit-reset") ?? headers.get("x-ratelimit-reset");
  if (reset) {
    const epoch = Number(reset);
    if (Number.isFinite(epoch)) return Math.max(0, epoch * 1000 - Date.now());
  }
  return null;
}

/** A 429 was SEEN: multiplicative back-off on the first signal + the cooldown
 *  gate (the vendor's own timing when it says one, else exponential). */
export function vendorRateLimited(headers?: Headers): void {
  rateLimitedCount++;
  limit = Math.max(VENDOR_FLOOR, Math.floor(limit / 2));
  successStreak = 0;
  const honored = headers ? retryAfterMs(headers) : null;
  const hold = honored ?? cooldownMs;
  cooldownUntil = Math.max(cooldownUntil, Date.now() + hold);
  if (honored == null) cooldownMs = Math.min(VENDOR_COOLDOWN_CAP_MS, cooldownMs * 2);
}

/** The gates' combined hold — exported for the pins. */
export function poolHoldMs(): number {
  return Math.max(0, Math.max(nextStartAt, cooldownUntil) - Date.now());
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
  // X50.4: the RATE gate under the concurrency gate — SLOT TICKETS, not a
  // shared hold: each caller takes its own start slot synchronously, so 19
  // callers waking from one cooldown start 100 ms APART (x42-33-bl measured
  // the naive version bursting to peak 19 the moment the hold lapsed). The
  // caller's deadline still rules: an abort while waiting rejects, the call
  // never starts (the X46.1e rule extends to the gates).
  const mySlot = Math.max(Date.now(), nextStartAt, cooldownUntil);
  nextStartAt = mySlot + VENDOR_MIN_INTERVAL_MS;
  const hold = mySlot - Date.now();
  if (hold > 0) {
    if (signal?.aborted) throw new Error("vendor pool: caller's deadline fired while rate-held — the call never starts (X46.1e)");
    await sleepImpl(hold);
    if (signal?.aborted) throw new Error("vendor pool: caller's deadline fired while rate-held — the call never starts (X46.1e)");
  }
  inFlight++;
  try {
    const res = await fetch(url, init);
    if (res.status === 429) vendorRateLimited(res.headers);
    else if (res.ok) {
      successStreak++;
      cooldownMs = VENDOR_COOLDOWN_BASE_MS; // a healthy answer resets the back-off width
      if (successStreak >= 20 && limit < VENDOR_CEIL) { limit++; successStreak = 0; }
    }
    return res;
  } finally {
    inFlight--;
    const next = waiters.shift();
    if (next) next();
  }
}
