import type { WatchEvent } from "./detect";

/**
 * F10 watcher — IMPACT. First-order deterministic deltas with the method
 * named; the honesty rule is structural: when we cannot derive a defensible
 * number, impact is NULL and the update stays qualitative — a fabricated
 * Δ$/mt is worse than none (same rule the signals engine enforces).
 *
 * A full voyage-v2 engine delta run per event is the documented upgrade path;
 * it needs a complete estimate input per desk stem, which client_profiles do
 * not yet carry. `method` makes today's approximation visible, not implied.
 */

export interface Impact {
  method: "first-order";
  delta_usd_per_mt: number;
  direction: "cost_up" | "cost_down";
  basis: string;               // what the division was — audit trail in words
  assumed: string[];           // every assumption named (SOW: sourced|assumed)
}

/** SOW beachhead stem when the inquiry does not state one — named as assumed. */
export const DEFAULT_STEM_MT = 30_000;

export function firstOrderImpact(event: WatchEvent, stemMt: number | null): Impact | null {
  const assumed: string[] = [];
  let qty = stemMt ?? null;
  if (qty == null) {
    qty = DEFAULT_STEM_MT;
    assumed.push(`stem ${DEFAULT_STEM_MT.toLocaleString("en-US")} mt (no active-inquiry quantity)`);
  }
  if (qty <= 0) return null;

  if (event.topic === "port_da") {
    const delta = typeof event.facts.delta_usd === "number" ? event.facts.delta_usd : null;
    if (delta == null || delta === 0) return null;
    const perMt = Math.round((Math.abs(delta) / qty) * 100) / 100;
    if (perMt === 0) return null; // sub-cent on this stem — "$0/mt" is noise, not a fact
    return {
      method: "first-order",
      delta_usd_per_mt: perMt,
      direction: delta > 0 ? "cost_up" : "cost_down",
      basis: `DA change $${Math.abs(delta).toLocaleString("en-US")} ÷ ${qty.toLocaleString("en-US")} mt`,
      assumed,
    };
  }

  // Congestion needs a daily cost basis (hire + fuel) we do not have per desk
  // yet; cell moves are already expressed in the index's own unit. Both stay
  // qualitative rather than inventing a rate.
  return null;
}
