/**
 * The seat vocabulary, in one place.
 *
 * Shared by the onboarding picker, the negotiation view's "acting for" control
 * and `/api/onboarding`'s validator, and pinned to 0047's CHECK constraint by
 * `tests/onboarding.test.ts`. Three copies of a vocabulary drift, and the one
 * that drifts is the one that silently produces a seat `resolveSide` cannot
 * classify — which renders every rate unsigned rather than erroring.
 */
export const SEATS = ["broker", "owner", "charterer", "operator"] as const;
export type Seat = (typeof SEATS)[number];

/**
 * What each seat OPENS — the live panel beside the picker.
 *
 * Every line here is a capability that already exists in the product. This
 * screen is the first thing a broker sees, and a promise made here is the one
 * they will remember when it turns out not to be true. Nothing aspirational.
 */
export const SEAT_MEANING: Record<Seat, { label: string; blurb: string; opens: string[] }> = {
  broker: {
    label: "Broker",
    blurb: "You work orders and tonnage for other people's accounts.",
    opens: [
      "Both funnels: cargo → ships and ship → cargoes",
      "Counter reads framed from whichever side you are acting for that day",
      "The market plane, once an inbox is connected",
    ],
  },
  owner: {
    label: "Owner / owner's office",
    blurb: "You have ships to fix.",
    opens: [
      "Ship → best cargo, ranked by TCE to you",
      "Walk-away priced as a FLOOR — go no lower",
      "Voyage alerts on ships already fixed: ETA slip, laycan risk, waiting for berth",
    ],
  },
  charterer: {
    label: "Charterer",
    blurb: "You have cargo to move.",
    opens: [
      "Cargo → shortlist of ships that can actually lift the stem",
      "Walk-away priced as a CEILING — pay no more",
      "Laytime and demurrage exposure on your own terms",
    ],
  },
  operator: {
    label: "Operator",
    blurb: "You trade the spread and run the voyages.",
    opens: [
      "Both sides of every read, with no default direction",
      "Voyage execution: progress, deviation, projected demurrage",
      "Port cost and congestion movement on your lanes",
    ],
  },
};
