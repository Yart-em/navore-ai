/**
 * The nego-lead indicator (Market-Execution-SOW X4.2) — the new alpha: firm
 * negotiation levels (3h embargo) lead fixtures (12h) by construction. Per
 * route: the spread of live firm counters vs last done, and the DIRECTION of
 * the counter sequence (are counters converging up or down?).
 *
 * Pure core, exported — the verdict grammar (X4.4) and the eval harness both
 * score THIS, never a re-implementation. Levels arrive in time order from
 * market_negos.levels; last done from market_fixtures (12h plane).
 */

export interface NegoLevel {
  value: number;
  at: string;
}

export interface NegoLead {
  last_done: number | null;
  last_counter: number | null;
  /** last counter − last done, $/mt. Null without both sides. */
  spread: number | null;
  spread_pct: number | null;
  /** Sequence direction over the window: converging up, down, or flat. */
  direction: "up" | "down" | "flat" | "none";
  n_counters: number;
  note: string;
}

/** A sequence moves when its ends differ by more than this (relative). */
export const NEGO_DIRECTION_THRESHOLD = 0.01;

export function computeNegoLead(
  levels: readonly NegoLevel[],
  lastDone: { value: number; at: string } | null,
): NegoLead {
  const ordered = [...levels].filter((l) => Number.isFinite(l.value)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const lastCounter = ordered.length ? ordered[ordered.length - 1].value : null;

  let direction: NegoLead["direction"] = "none";
  if (ordered.length >= 2) {
    const first = ordered[0].value;
    const last = ordered[ordered.length - 1].value;
    if (first !== 0) {
      const move = (last - first) / Math.abs(first);
      direction = move > NEGO_DIRECTION_THRESHOLD ? "up" : move < -NEGO_DIRECTION_THRESHOLD ? "down" : "flat";
    }
  }

  const spread = lastCounter != null && lastDone != null ? lastCounter - lastDone.value : null;
  const spreadPct = spread != null && lastDone != null && lastDone.value !== 0 ? (spread / lastDone.value) * 100 : null;

  return {
    last_done: lastDone?.value ?? null,
    last_counter: lastCounter,
    spread: spread != null ? Math.round(spread * 100) / 100 : null,
    spread_pct: spreadPct != null ? Math.round(spreadPct * 100) / 100 : null,
    direction,
    n_counters: ordered.length,
    note:
      lastCounter == null
        ? "no live counters on the route (3h plane empty)"
        : `last counter ${lastCounter}${lastDone != null ? ` vs last done ${lastDone.value} (12h plane)` : " — no released fixture on the route yet"}; sequence ${direction} over ${ordered.length} counter(s)`,
  };
}
