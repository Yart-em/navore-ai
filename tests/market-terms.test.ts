import { test } from "node:test";
import assert from "node:assert/strict";
import { MARKET_TERMS, MARKET_TERMS_VERSION, MARKET_TERMS_SUMMARY } from "../lib/market/terms";

/**
 * X8.1 says the participation agreement is "a signup gate, not a buried
 * clause", and X8.3 records a residual risk that is "documented, not hidden".
 * Both are properties of the TEXT, so they are asserted against the text.
 *
 * `lib/market/terms.ts` is co-edited by two sessions and changed shape three
 * times in fifteen minutes. These tests are the contract between whoever owns
 * the wording and the gate that renders it.
 */

/** Kept in step with `CAUTION_HEADING` in components/MarketTermsGate.tsx. */
const CAUTION_HEADING = /risk|contribute/i;

test("the agreement still says what a firm gives up, and it is styled as such", () => {
  // The gate colours a section by matching its heading. Rename a heading and
  // the risk disclosure silently renders in the same grey as the benefits —
  // exactly the "buried clause" X8.1 forbids, and invisible to tsc.
  const flagged = MARKET_TERMS.filter((s) => CAUTION_HEADING.test(s.heading));
  assert.ok(
    flagged.length >= 2,
    `Only ${flagged.length} section heading(s) match the caution pattern ${CAUTION_HEADING}. ` +
    `Either a heading was renamed (update the pattern in BOTH this file and ` +
    `components/MarketTermsGate.tsx) or a section was dropped. Headings now: ` +
    MARKET_TERMS.map((s) => `"${s.heading}"`).join(", "),
  );
});

test("the residual de-anonymisation risk is disclosed, not just the ladder", () => {
  // X8.3: "Residual risk — a thin route + a known ship can de-anonymise a nego
  // — is documented, not hidden." A gate that lists only the embargo timings
  // tells a firm WHAT releases without telling it what that can cost.
  const all = MARKET_TERMS.flatMap((s) => s.body).join(" ").toLowerCase();
  assert.match(all, /thin route/, "the thin-route de-anonymisation risk must be stated");
  // The PROPERTY — somewhere the text must deny that the mitigations amount to
  // anonymity — not one spelling of it. This assertion went red when the
  // sentence was rewritten from "that is not anonymity" to "None of that is
  // anonymity", which is the stronger claim: the test was pinning wording.
  assert.ok(
    /\bnot anonymity\b/.test(all) || /none of (that|this) is anonymity/.test(all),
    "the text must state plainly that the mitigations are not anonymity; " +
    "found no such sentence in: " + all.slice(0, 400),
  );
  assert.match(all, /more aggressive/, "the 3h firm-nego rung must be named as more aggressive than market practice");
});

test("the P&C escape hatch is on the page a firm signs", () => {
  // X8.2 is the mitigation for X8.3. Disclosing the risk without the remedy in
  // the same document leaves a desk with a P&C obligation no stated way out.
  const all = MARKET_TERMS.flatMap((s) => s.body).join(" ").toLowerCase();
  assert.match(all, /private/, "the private-before-embargo control must be described");
});

test("the version is bumped whenever the text is, and the summary is not empty", () => {
  // The consent route writes this version into the audit log and 409s a stale
  // one. A version that does not move with the text makes every past
  // acceptance point at a document nobody can reconstruct.
  assert.match(MARKET_TERMS_VERSION, /^market-terms-\d{4}-\d{2}-\d{2}(\.\d+)?$/);
  assert.ok(MARKET_TERMS_SUMMARY.trim().length > 40, "the one-line summary carries the gate");
  assert.ok(MARKET_TERMS.length >= 5, "sections were dropped — check what left the agreement");
});
