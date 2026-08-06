/**
 * X42.14(b) — the GLOBAL concurrency budget for LLM calls, adaptive (AIMD).
 *
 * Field data (copilot, 2026-08-06): the ceiling is the PROVIDER, not the
 * invocation count. 1 drain invocation at 16-wide = ~85 msgs/300s; 4 parallel
 * invocations (~64 concurrent Luna calls) = TOTAL STALL — twenty minutes of
 * zero completions, instant recovery on kill. So every LLM call in this
 * process passes one shared gate:
 *
 *   - start at START slots (~24 — today's measured provider ceiling);
 *   - additive ramp: +1 slot per RAMP_EVERY consecutive successful calls,
 *     capped at CEIL (latency holding = headroom);
 *   - multiplicative back-off on the FIRST 429 seen: limit halves, floor
 *     FLOOR. Never a stall, always a back-off trace (the SOW's acceptance
 *     asks for traces, not stalls).
 *
 * HONEST SCOPE: this is a per-process budget (one serverless instance). The
 * cascade's sequential chain plus the demoted crons bound instance count
 * today; a cross-instance (DB-leased) budget is the documented answer when
 * parallel instances become routine — named, not hidden.
 */

export interface BudgetSnapshot {
  limit: number;
  inFlight: number;
  waiting: number;
  totalAcquired: number;
  totalRateLimited: number;
}

export class AimdBudget {
  private limit: number;
  private inFlight = 0;
  private waiters: { resolve: () => void; timer: NodeJS.Timeout }[] = [];
  private successStreak = 0;
  private acquired = 0;
  private rateLimitedCount = 0;

  constructor(
    private readonly opts: {
      start?: number;
      floor?: number;
      ceil?: number;
      rampEvery?: number;
    } = {},
  ) {
    this.limit = opts.start ?? 24;
  }

  snapshot(): BudgetSnapshot {
    return {
      limit: this.limit,
      inFlight: this.inFlight,
      waiting: this.waiters.length,
      totalAcquired: this.acquired,
      totalRateLimited: this.rateLimitedCount,
    };
  }

  /** Take a slot, waiting up to `deadlineMs` for one. Throws on deadline —
   *  the caller's own budget accounting decides what that means (retry later). */
  async acquire(deadlineMs: number): Promise<() => void> {
    if (this.inFlight < this.limit) return Promise.resolve(this.take());
    return new Promise<() => void>((resolve, reject) => {
      const w = {
        resolve: () => { clearTimeout(w.timer); resolve(this.take()); },
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(new Error(`llm budget: no slot within ${deadlineMs}ms (limit ${this.limit}, in-flight ${this.inFlight}) — the provider ceiling, not a stall; retry at the next slice`));
        }, deadlineMs),
      };
      this.waiters.push(w);
    });
  }

  private take(): () => void {
    this.inFlight++;
    this.acquired++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight = Math.max(0, this.inFlight - 1);
      const next = this.waiters.shift();
      if (next) next.resolve();
    };
  }

  /** A call completed successfully: additive ramp while latency holds. */
  success(): void {
    this.successStreak++;
    if (this.successStreak >= (this.opts.rampEvery ?? 10) && this.limit < (this.opts.ceil ?? 48)) {
      this.limit++;
      this.successStreak = 0;
    }
  }

  /** A 429 was SEEN (even a retried one): multiplicative back-off, first signal. */
  rateLimited(): void {
    this.rateLimitedCount++;
    this.limit = Math.max(this.opts.floor ?? 4, Math.floor(this.limit / 2));
    this.successStreak = 0;
  }
}

/** The process-global instance every LLM call shares. */
export const llmBudget = new AimdBudget({ start: 24, floor: 4, ceil: 48, rampEvery: 10 });
