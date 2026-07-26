/**
 * The desk-visibility COARSENING unit — the one and only piece of code that
 * turns sibling-desk rows into a Layer-2 ("elsewhere in your firm") signal.
 * Requirements from HANDOFF 2026-07-26 (Artem's desk-visibility model, the
 * coarsening half reassigned to this lane):
 *
 *   - PURE and single. No I/O, no clock read inside (`now` is injected).
 *     There must be exactly ONE of these in the codebase — two copies of a
 *     confidentiality rule drift, and the copy that drifts is the one that
 *     leaks. Never reimplement; import.
 *   - Return NOTHING when the floor is not met. Emitting null is the safe
 *     direction: a desk learning nothing is correct; a desk learning a
 *     sibling's exact position is a leak that cannot be undone. Hard floor at
 *     >= 2 rows regardless of the configured min_rows.
 *   - BANDS, never points. A cluster of near-identical values still widens to
 *     at least ±3% of the midpoint, or "$33.00–33.00" hands over the number
 *     the band exists to hide.
 *   - ONE cell, ONE unit, ONE currency per signal. Mixing them lets a desk
 *     difference two signals and recover a single row — the classic
 *     aggregation attack. Mixed input is rejected (null).
 *   - COARSE RECENCY ("this week"), never a timestamp — a timestamp plus a
 *     cell is often a unique key.
 *   - The label must NOT claim anonymity. Within a 2–5 desk firm nothing is
 *     truly anonymous; the cross-tenant k>=3 rule does not transfer.
 *   - assertNoIdentityFields THROWS if counterparty / vessel_name / imo /
 *     desk_id / tenant_id survives into an outbound payload. Retrieval should
 *     never hand raw rows onward, but this failure is silent when it happens
 *     and expensive when it ships.
 *
 * Reminder for the retrieval layer (copilot, lib/chat): coarsen BEFORE the
 * context window, never at render. Raw sibling values in the prompt plus an
 * instruction to "only hint" is not a boundary, it is a request.
 */

/** Honest wording, by requirement: de-identified, NOT "anonymous". */
export const SIBLING_SIGNAL_LABEL =
  "from elsewhere in your firm · de-identified, not quotable" as const;

/** Below this many rows there is no aggregate, only positions. Hard clamp. */
export const HARD_MIN_ROWS = 2;

/** A point band is a leak: bands widen to at least this fraction of the midpoint, per side. */
export const MIN_BAND_REL_HALF_WIDTH = 0.03;

export type RecencyBucket = "this week" | "last week" | "this month" | "older";

export interface SiblingRow {
  market_cell_id: number | string;
  value: number;
  unit?: string | null;
  currency?: string | null;
  /** ISO timestamp — coarsened to a RecencyBucket, never passed through. */
  observed_at: string;
  /** Raw rows carry counterparty/vessel_name/imo/desk_id/tenant_id — consumed, never emitted. */
  [key: string]: unknown;
}

export interface CoarsenedSignal {
  market_cell_id: number | string;
  band_low: number;
  band_high: number;
  unit: string | null;
  currency: string | null;
  n_rows: number;
  recency: RecencyBucket;
  label: typeof SIBLING_SIGNAL_LABEL;
}

export interface CoarsenOptions {
  /** Injected clock — the unit never reads one itself. */
  now: Date;
  /**
   * The firm/desk-configured row floor (desk_visibility.min_rows). REQUIRED:
   * the only default lives in the database (0027), so there is exactly one
   * place a floor can drift. Clamped up to HARD_MIN_ROWS.
   */
  minRows: number;
}

const DAY_MS = 86_400_000;

function recencyBucket(newestMs: number, nowMs: number): RecencyBucket {
  const age = nowMs - newestMs;
  if (newestMs <= 0 || age < 0) return "older"; // unparsable or future-dated: say less, not more
  if (age <= 7 * DAY_MS) return "this week";
  if (age <= 14 * DAY_MS) return "last week";
  if (age <= 31 * DAY_MS) return "this month";
  return "older";
}

/**
 * Coarsen one group of sibling-desk rows into a single signal, or return null
 * when doing so would leak. The caller groups rows by (cell, unit, currency)
 * and calls once per group; a group that fails the checks must yield NOTHING,
 * never a partially-coarsened hint.
 */
export function coarsenSiblingRows(
  rows: readonly SiblingRow[],
  opts: CoarsenOptions,
): CoarsenedSignal | null {
  const floor = Math.max(HARD_MIN_ROWS, Math.trunc(opts.minRows));
  if (rows.length < floor) return null;

  // One cell, one unit, one currency — a mixed set would let the reader
  // difference this signal against a neighbour and recover a single row.
  const cell = rows[0].market_cell_id;
  const unit = rows[0].unit ?? null;
  const currency = rows[0].currency ?? null;
  let min = Infinity;
  let max = -Infinity;
  let newest = 0;
  for (const r of rows) {
    if (r.market_cell_id !== cell) return null;
    if ((r.unit ?? null) !== unit) return null;
    if ((r.currency ?? null) !== currency) return null;
    if (typeof r.value !== "number" || !Number.isFinite(r.value)) return null;
    if (r.value < min) min = r.value;
    if (r.value > max) max = r.value;
    const t = new Date(r.observed_at).getTime();
    if (Number.isFinite(t) && t > newest) newest = t;
  }

  const mid = (min + max) / 2;
  let half = Math.max((max - min) / 2, MIN_BAND_REL_HALF_WIDTH * Math.abs(mid));
  if (half === 0) half = 0.5; // an all-zero cluster still never emits a point

  // Round OUTWARD so the true values can never fall outside the printed band.
  const band_low = Math.floor((mid - half) * 1e4) / 1e4;
  const band_high = Math.ceil((mid + half) * 1e4) / 1e4;

  const signal: CoarsenedSignal = {
    market_cell_id: cell,
    band_low,
    band_high,
    unit,
    currency,
    n_rows: rows.length,
    recency: recencyBucket(newest, opts.now.getTime()),
    label: SIBLING_SIGNAL_LABEL,
  };
  // Belt and braces: the signal we just built must itself pass the boundary.
  assertNoIdentityFields(signal);
  return signal;
}

const FORBIDDEN_KEYS = new Set([
  "counterparty",
  "vessel_name",
  "imo",
  "desk_id",
  "tenant_id",
]);

/**
 * The boundary assertion: throws when an identity field survives into an
 * outbound payload, at any depth. Retrieval wraps anything sibling-derived in
 * this before it nears a context window — the failure mode it catches is
 * silent at write time and expensive at ship time.
 */
export function assertNoIdentityFields(payload: unknown, path = "payload"): void {
  if (payload === null || typeof payload !== "object") return;
  if (Array.isArray(payload)) {
    payload.forEach((v, i) => assertNoIdentityFields(v, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k.toLowerCase())) {
      throw new Error(
        `desk-visibility boundary violation: "${path}.${k}" carries identity. ` +
          `Sibling rows must be coarsened at retrieval, never quoted raw.`,
      );
    }
    assertNoIdentityFields(v, `${path}.${k}`);
  }
}
