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

export const MARKET_TERMS_VERSION = "market-terms-2026-07-26.2";

/** One honest sentence over the gate — what the deal IS, before the detail. */
export const MARKET_TERMS_SUMMARY =
  "What any desk hears, every desk sees — vessel and cargo identity intact, on a published embargo ladder. " +
  "The only thing the market never learns is which firm told it.";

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
      "Quotes and indications (non-firm): released immediately, both party names always stripped.",
      "Firm negotiation data (firm offers, counters, subs status): released 3 hours from event time, both party names and broker chain never stored.",
      "Fixtures: released 12 hours from fixture time, full detail including both accounts; commissions always stripped.",
    ],
  },
  {
    heading: "What is never shared",
    body: [
      "Which firm contributed a datum. Contributor anonymity is the only retained secrecy: no desk can ever tell which other desk contributed.",
      "Your counterparty names on pre-release data, message verbatim, sender identities, and commissions never leave your private plane.",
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
      "Party names are never stored on a negotiation and its timestamp is bucketed to 15 minutes, but that is not anonymity: on a thin route, with a ship whose position is public, a determined reader may still infer who was negotiating.",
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
