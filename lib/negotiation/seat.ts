/**
 * Which way "good" points, resolved once for the whole vertical.
 *
 * `acting_for` is a free-ish string (`charterer`, `owner`, `operator`,
 * `broker_for_<side>`), and every module that reads it was independently
 * deciding what it meant. That produced a real inversion: verify.ts tested
 * `actingFor === "charterer"` so a BROKER COVERING CHARTERERS fell through to
 * owner logic and got the opposite verdict, while options.ts resolved the same
 * seat correctly and countered downward. Verdict and counter pointed opposite
 * ways in the same answer.
 *
 * One resolver, used by both. A seat this cannot classify returns null, which
 * blocks the strategy — the correct outcome, because there is no neutral
 * estimate and half the time a guess is the exact inverse of the right advice.
 */

/** Which side of the deal the desk is on, in market terms. */
export type Side =
  /** Pays freight / needs tonnage. Wants the number LOW. */
  | "cargo"
  /** Provides the ship. Wants the number HIGH. */
  | "tonnage"
  /** Charters in and relets out — the spread, both directions at once. */
  | "spread";

export function resolveSide(actingFor: string | null | undefined): Side | null {
  if (!actingFor) return null;
  const s = actingFor.trim().toLowerCase();

  if (s === "charterer") return "cargo";
  if (s === "owner") return "tonnage";
  if (s === "operator") return "spread";

  if (s.startsWith("broker_for_")) {
    // A broker argues their principal's side, so the seat is whoever they cover.
    const covering = s.slice("broker_for_".length);
    if (covering.startsWith("charter")) return "cargo";
    if (covering.startsWith("owner") || covering.startsWith("disponent")) return "tonnage";
    if (covering.startsWith("operator")) return "spread";
    // A broker covering someone we cannot classify has no resolvable direction.
    return null;
  }
  return null;
}

/**
 * +1 when a HIGHER number is better for us, −1 when lower is.
 *
 * An operator sits on the spread and has no single direction, so it gets 0 and
 * callers must treat it as directionless rather than defaulting it to one side.
 */
export function favourableSign(side: Side | null): 1 | -1 | 0 {
  if (side === "tonnage") return 1;
  if (side === "cargo") return -1;
  return 0;
}
