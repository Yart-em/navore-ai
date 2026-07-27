import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MARKET_TERMS, MARKET_TERMS_VERSION, MARKET_TERMS_SUMMARY, CAUTION_HEADING} from "../lib/market/terms";

/**
 * X8.1 says the participation agreement is "a signup gate, not a buried
 * clause", and X8.3 records a residual risk that is "documented, not hidden".
 * Both are properties of the TEXT, so they are asserted against the text.
 *
 * `lib/market/terms.ts` is co-edited by two sessions and changed shape three
 * times in fifteen minutes. These tests are the contract between whoever owns
 * the wording and the gate that renders it.
 */

/*
 * IMPORTED, not re-typed. This file used to declare its own copy under a
 * comment saying "kept in step with components/MarketTermsGate.tsx" — and it
 * was not in step: a heading was renamed, the component's pattern was updated,
 * and this copy went on asserting against a pattern the product no longer
 * used. The test agreed with itself while disagreeing with the screen.
 */

test("the agreement still says what a firm gives up, and it is styled as such", () => {
  // The gate colours a section by matching its heading. Rename a heading and
  // the risk disclosure silently renders in the same grey as the benefits —
  // exactly the "buried clause" X8.1 forbids, and invisible to tsc.
  const flagged = MARKET_TERMS.filter((s) => CAUTION_HEADING.test(s.heading));
  /*
   * BY SECTION, not by count.
   *
   * This used to assert `flagged.length >= 2`, which the "contribute" and
   * "risk" sections satisfied between them — so the headline-terms section,
   * which discloses that an unmarked party name can reach the shared plane,
   * rendered in the same grey as the benefits and the count never dropped
   * below two. A threshold cannot tell you WHICH disclosure went unstyled.
   *
   * Each entry below is a thing a firm gives up. If a heading is renamed, fix
   * the pattern — do not delete the entry.
   */
  for (const owed of [/contribute/i, /risk/i, /headline terms/i]) {
    const section = MARKET_TERMS.find((s) => owed.test(s.heading));
    assert.ok(section, `no section matches ${owed} — was it renamed or removed?`);
    assert.ok(
      CAUTION_HEADING.test(section.heading),
      `"${section.heading}" describes what a firm gives up but renders in the same grey as the benefits — ` +
      `add it to CAUTION_HEADING in lib/market/terms.ts`,
    );
  }
  assert.ok(
    flagged.length >= 3,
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

/**
 * A content fingerprint over the agreement text, pinned to its version.
 *
 * Every one of these survived a full suite run: rolling MARKET_TERMS_VERSION
 * back from .4 to .3; changing the negotiation embargo from "3 hours" to
 * "30 minutes"; rewriting "What it cannot remove: a party name written with no
 * marker" into "Every party name is removed."; turning give-to-get into "open
 * to all participants"; and softening "No desk can ever tell which other desk a
 * record came from" to "usually".
 *
 * A version rollback re-opens the gate to firms that only ever accepted the
 * older document. A silent text edit means the consent record on file points at
 * words nobody was shown. The file's own docstring says "bump on any
 * substantive change" — and nothing enforced it, so the instruction was a
 * request rather than a rule.
 *
 * To change the text: edit it, bump MARKET_TERMS_VERSION, write the migration
 * that re-pins market_participation_ok(), then update the hash below. Three
 * deliberate steps, which is the point — a customer has to re-accept.
 */
const TERMS_FINGERPRINT: Record<string, string> = {
  "market-terms-2026-07-27.4": "4216224b4d32ff0d3cba3ee5a2cb4f45",
};

/*
 * SHA-256, not a rolling 32-bit hash.
 *
 * The first version of this used djb2-xor, and an adversarial round broke it in
 * 0.16 SECONDS: djb2 is a per-character bijection, so a meet-in-the-middle over
 * a 12-character suffix finds a second preimage instantly. The executed attack
 * changed the firm-negotiation embargo on a SIGNED agreement from 3 hours to 30
 * minutes, appended twelve invisible codepoints (NBSP, ZWJ, ZWNJ, BOM,
 * MONGOLIAN VOWEL SEPARATOR) to another section, and the fingerprint came out
 * byte-identical with the whole suite green. No version bump, no migration, no
 * re-consent, and the padding renders as nothing on screen.
 *
 * A tamper-evident seal that can be forged faster than it can be computed is
 * worse than none: it converts "nobody checked" into "something checked and
 * approved". `node:crypto` is in the standard library; there was never a reason
 * to hand-roll this.
 */
function fingerprint(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 32);
}

test("the agreement text cannot change without a version bump", () => {
  const text = MARKET_TERMS_SUMMARY + "\u0000" +
    MARKET_TERMS.map((s) => `${s.heading}\u0001${s.body.join("\u0002")}`).join("\u0003");
  const actual = fingerprint(text);
  const expected = TERMS_FINGERPRINT[MARKET_TERMS_VERSION];

  assert.ok(
    expected !== undefined,
    `MARKET_TERMS_VERSION is "${MARKET_TERMS_VERSION}", which has no fingerprint recorded. If you bumped the ` +
    `version, add "${MARKET_TERMS_VERSION}": "${actual}" to TERMS_FINGERPRINT — and make sure the migration ` +
    `re-pinning market_participation_ok() went with it, or the market plane returns zero rows to every tenant.`,
  );
  assert.equal(
    actual, expected,
    `The agreement text changed but MARKET_TERMS_VERSION is still "${MARKET_TERMS_VERSION}". Consent is to a ` +
    `SPECIFIC document: leaving the version alone means every stored acceptance now points at words the signer ` +
    `never saw. Bump the version, add the migration, and record the new fingerprint (${actual}).`,
  );
});
