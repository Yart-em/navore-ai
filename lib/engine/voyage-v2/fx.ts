/**
 * Dated FX conversion (SOW F6 spec): monetary inputs may arrive in any
 * currency; the estimate converts with the DATED rate and stamps it. An FX
 * rate is sourced data — missing means fail loud, never an invented rate.
 *
 * Frankfurter.app (ECB reference rates, public, dated) is the default source.
 */

export interface FxRate {
  from_ccy: string;
  to_ccy: string;
  rate: number;
  date: string; // ISO date of the rate
  source: string;
}

export class FxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FxError";
  }
}

/** Latest dated rate from→to at or before `at` (defaults to today). */
export async function fetchFxRate(fromCcy: string, toCcy: string, at?: string): Promise<FxRate> {
  if (fromCcy === toCcy) {
    return { from_ccy: fromCcy, to_ccy: toCcy, rate: 1, date: at ?? "same", source: "identity" };
  }
  const day = (at ?? new Date().toISOString().slice(0, 10)).slice(0, 10);
  const url = `https://api.frankfurter.app/${day}?from=${encodeURIComponent(fromCcy)}&to=${encodeURIComponent(toCcy)}`;
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new FxError(`FX source unreachable: ${(e as Error).message}`);
  }
  if (!res.ok) throw new FxError(`FX ${res.status} for ${fromCcy}→${toCcy} at ${day} — no rate, no conversion`);
  const payload = (await res.json()) as { amount?: number; base?: string; date?: string; rates?: Record<string, number> };
  const rate = payload.rates?.[toCcy];
  if (typeof rate !== "number" || rate <= 0) {
    throw new FxError(`no ${fromCcy}→${toCcy} rate at ${day} — unsupported pair or holiday gap; supply the rate explicitly`);
  }
  return { from_ccy: fromCcy, to_ccy: toCcy, rate, date: payload.date ?? day, source: "frankfurter.app (ECB reference)" };
}

/** Deterministic conversion once a rate exists. */
export function convert(amount: number, rate: FxRate): number {
  return amount * rate.rate;
}
