/**
 * The participation agreement (Market-Execution-SOW X8.1): ONE version string
 * and ONE text, read by both the consent API and the UI that renders it — a
 * consent record that cannot say which text was on screen is not evidence of
 * anything. Bump MARKET_TERMS_VERSION on any substantive change; the consent
 * route rejects acceptances of superseded text with a 409.
 *
 * The text tracks the SOW's own words (X0 decision record + X8.1), so what
 * the tenant signs is what was decided.
 */

export const MARKET_TERMS_VERSION = "market-terms-2026-07-27.4";

/** One honest sentence over the gate — what the deal IS, before the detail. */
export const MARKET_TERMS_SUMMARY =
  "What any desk hears, every desk sees — vessel and cargo identity intact, on a published embargo ladder. " +
  "The only thing the market never learns is which firm told it.";

/**
 * Which headings describe what a firm GIVES UP, and so must carry the caution
 * colour rather than the same grey as the benefits.
 *
 * It lives HERE, next to the text it classifies, because it had two homes: one
 * in `MarketTermsGate.tsx` and a hand-copied twin in `tests/market-terms.test.ts`
 * under a comment reading "kept in step with". They drifted the moment a
 * heading was renamed — the component was updated, the test's copy was not, and
 * the test went on asserting against a pattern the product no longer used. A
 * convention is not an enforcement; this is the same seam that produced the
 * duplicated seat vocabulary.
 */
export const CAUTION_HEADING = /risk|contribute|headline terms/i;

export interface TermsSection {
  heading: string;
  body: string[];
}

export const MARKET_TERMS: TermsSection[] = [
  {
    heading: "What your connected inboxes contribute",
    body: [
      "Fixture reports, open tonnage positions, cargo orders, quotes, and firm negotiation levels heard by any desk in your firm become visible to every other firm on Navore, with vessel and cargo identity intact, on the embargo ladder below.",
      "Own-firm data stays visible to your own desks immediately and in full.",
    ],
  },
  {
    heading: "The embargo ladder",
    body: [
      "Open tonnage positions and cargo stems: released immediately.",
      "Firm negotiation data (firm offers, counters, subs status): released 3 hours after the level was sent or received. Party names and the broker chain are not stored on these records.",
      "Fixtures: released 12 hours after the END OF THE DAY the fixture was concluded — so between 12 and 36 hours, depending on the hour of the day it was done. We round to the end of the day because that is the precision a fixture date is reported in, and we would rather hold a record too long than release it early.",
      "A fixture record carries the vessel, the route, the laycan, the quantity and the rate as heard, plus a short line of headline terms. Read the next section for what that line can and cannot contain.",
    ],
  },
  {
    heading: "What is never shared",
    body: [
      "Which firm contributed a datum. No desk can ever tell which other desk a record came from — that is the secrecy we treat as absolute, and the one we engineer hardest to keep.",
      "Your message text, sender addresses and handles, and your desk and user identities stay in your private plane. They are not copied into the shared records.",
    ],
  },
  {
    // The `.3` version of this section said: "We are building the redaction.
    // Until it ships we will not tell you the line is clean, because we would
    // be telling you something we have not verified." It has now shipped
    // (`lib/market/redact.ts`, at the single release-time write path in
    // `release.ts`), so the section is REWRITTEN rather than deleted.
    //
    // Deleting it would have restored the promise the `.3` version withdrew,
    // and that promise is still not fully true: the wall catches markers, and
    // a party name written with no marker at all has no marker to catch. The
    // redactor's own header says so. A section that says "we redact this line"
    // and stops there would be the same failure with a better excuse.
    heading: "The headline terms line, and what redaction does and does not catch",
    body: [
      "Each released fixture carries a short free-text line of headline terms, taken from how the fixture was reported to your desk. Before it reaches the shared plane it passes through a redaction step — at release time only, so your own desks keep the line exactly as it arrived.",
      "What it removes: commission and address-commission figures in the usual notations; clauses naming a beneficiary or an account (acct, a/c, c/o, \"for account of\"); colon-led party naming such as \"chrtrs: …\"; email addresses; and telephone numbers. Anything it cannot make safe is dropped, and a line whose every clause is unsafe is withheld entirely rather than published half-cleaned. The line is capped at 240 characters.",
      "What it cannot remove: a party name written with no marker around it — \"Cargill at 12.50\" reads to a machine exactly like a place or a vessel would. No deterministic rule catches that, and we are not going to claim otherwise. It is the residual this agreement's P&C escape hatch exists for.",
      "So: the line is materially safer than it was, and it is not a guarantee. If a deal is sensitive, mark it private before its release window rather than relying on the redaction.",
    ],
  },
  {
    heading: "The P&C escape hatch",
    body: [
      "A desk may mark a specific thread or deal private before its embargo expires; flagged data never releases.",
      "This honors contractual confidentiality clauses — if a deal carries one, mark it before the clock runs out.",
    ],
  },
  {
    // X8.3 — "Known risk, accepted ... documented, not hidden". Added by [ui]:
    // the ladder above states WHAT releases and when, but a firm cannot weigh
    // that without being told the 3h firm-nego rung is more aggressive than
    // physical-market practice and that bucketing is not anonymity. Omitting it
    // would make this exactly the buried clause X8.1 forbids. Version bumped
    // with it, so no acceptance can point at text that lacked this.
    heading: "The risk we are not going to talk around",
    body: [
      "Releasing live firm negotiation levels at 3 hours is more aggressive than physical-market practice — fixture reports circulate, live firm levels usually do not.",
      "Party names are not stored on a negotiation, and the time we PUBLISH a record is rounded to 15 minutes. The time the event itself happened is carried at full precision, together with the round number — so a reader sees the sequence of a negotiation, not just its level.",
      "None of that is anonymity. On a thin route, with a ship whose position is public, a determined reader may still work out who was negotiating.",
      "If a charterparty binds you to keep a deal private, mark it before its embargo expires, or do not connect the mailbox that carries it.",
    ],
  },
  {
    heading: "Give to get",
    body: [
      "Reading the market plane requires a connected, ingesting inbox.",
      "Contribution volume is not metered today; the platform may price free-riding later with notice.",
    ],
  },
];
