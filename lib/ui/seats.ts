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
 * The seats a NEGOTIATION can be read from — a strict subset, and deliberately
 * not the same list. `lib/negotiation/options.ts:75` takes
 * charterer | owner | operator; "broker" is not a side, it is a job. A broker
 * acts for one side on any given deal and says which on the card.
 */
export const ACTING_SEATS = ["charterer", "owner", "operator"] as const;
export type ActingSeat = (typeof ACTING_SEATS)[number];

/**
 * Saved seats → the default side of a negotiation read.
 *
 * This function is the only reason `users.seats` is not a WRITE-ONLY column.
 * Before it existed, onboarding told a broker their seat "decides which way we
 * frame a rate" and then nothing anywhere read the column — an owner who
 * picked "Owner" still got a CEILING until they happened to notice a chip on
 * another screen. The promise is kept here or it is not kept at all.
 *
 * Returns null when the seats do not name exactly ONE side. A firm that is both
 * owner and charterer has no default direction, and guessing one is worse than
 * asking: a walk-away shown as a floor when it is a ceiling is not a cosmetic
 * error, it is the wrong side of the number they are about to quote.
 */
export function defaultActingFor(seats: readonly Seat[]): ActingSeat | null {
  const sides = ACTING_SEATS.filter((s) => (seats as readonly string[]).includes(s));
  return sides.length === 1 ? sides[0] : null;
}

/**
 * What each seat OPENS — the live panel beside the picker.
 *
 * ⚠️ EVERY LINE HERE MUST BE REACHABLE FROM THE UI BY THE PERSON READING IT.
 * Not "the engine exists" — reachable, by a signed-in human, by clicking.
 *
 * A QA round found EIGHT of eleven lines false, every one the same way: the
 * engine was real, and the route in front of it was `x-ingest-secret`-gated, so
 * no signed-in human could ever call it. The cargo funnel, the laytime engine,
 * voyage alerts and voyage execution are all still in that state, and
 * `port_context` is READ by four call sites and WRITTEN BY NONE — so the
 * congestion line could never have fired under any circumstances. None of them
 * are listed here until a person can reach them.
 *
 * `tests/onboarding.test.ts` pins this file to the set of routes a component
 * actually fetches, which is what makes the paragraph above enforceable rather
 * than merely well-intentioned.
 */
export const SEAT_MEANING: Record<Seat, { label: string; blurb: string; opens: string[] }> = {
  broker: {
    label: "Broker",
    blurb: "You work orders and tonnage for other people's accounts.",
    opens: [
      "Rate reads framed from whichever side you are acting for — you say which, per deal",
      "Ask anything of your own desk's mail: what moved, what is open, what was fixed",
      "The open tonnage board, built from what your inboxes have heard",
    ],
  },
  owner: {
    label: "Owner / owner's office",
    blurb: "You have ships to fix.",
    opens: [
      "Walk-away priced as a FLOOR — go no lower",
      "Counters checked against a breakeven the engine ran, not against a feel",
      "The open tonnage board, built from what your inboxes have heard",
    ],
  },
  charterer: {
    label: "Charterer",
    blurb: "You have cargo to move.",
    opens: [
      "Walk-away priced as a CEILING — pay no more",
      "Counters checked against a breakeven the engine ran, not against a feel",
      "Voyage estimates you can re-run and diff against the last version",
    ],
  },
  operator: {
    label: "Operator",
    blurb: "You trade the spread and run the voyages.",
    opens: [
      // Deliberately the unflattering version. `options.ts:119` returns
      // UNVERIFIABLE for an operator — "a single counter has no direction". The
      // line this replaces claimed "both sides of every read", which is not a
      // softer way of saying the same thing, it is the opposite of what the
      // product does.
      "Reads left UNSIGNED rather than guessed — a single counter has no direction when you trade the spread",
      "Ask anything of your own desk's mail: what moved, what is open, what was fixed",
      "The open tonnage board, built from what your inboxes have heard",
    ],
  },
};
