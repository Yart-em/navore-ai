import { test } from "node:test";
import assert from "node:assert/strict";
import { redactTermsHeadline, HEADLINE_MAX_CHARS } from "../lib/market/redact";
import { fixtureToMarketRow } from "../lib/market/release";

/**
 * The X8.1 wall. Two halves matter equally: the catches (commissions,
 * beneficiaries, contacts must NEVER reach the shared plane) and the false
 * positives (a normal headline must survive intact — redaction that eats
 * legitimate terms quietly degrades the product into empty cards).
 */

test("null/empty input → null out, nothing redacted", () => {
  assert.deepEqual(redactTermsHeadline(null), { text: null, redacted: [] });
  assert.deepEqual(redactTermsHeadline("   "), { text: null, redacted: [] });
});

test("the round-5 example fails fully closed: '3.75% ttl comm + 1.25 addcomm, acct Cargill' → null", () => {
  const r = redactTermsHeadline("3.75% ttl comm + 1.25 addcomm, acct Cargill");
  assert.equal(r.text, null);
  assert.ok(r.redacted.includes("commission") && r.redacted.includes("beneficiary"));
});

test("every commission notation dies: comm, addcomm, adcom, ttl comm, commission, brokerage", () => {
  for (const s of ["2.5% comm", "comm 2.5%", "1.25 addcomm", "1.25 ADCOM", "3.75% ttl comm",
    "address commission 1.25%", "2.5% commission", "brokerage 2.5%", "COMM 2.5%"]) {
    assert.equal(redactTermsHeadline(s).text, null, `must redact: ${s}`);
  }
});

test("beneficiary clauses die: acct, a/c, account of, for account of, c/o", () => {
  for (const s of ["acct Cargill", "Acct BUNGE", "a/c Glencore", "account of ADM",
    "for account of Cofco", "for the account of Louis Dreyfus", "c/o Trafigura", "care of Vitol"]) {
    assert.equal(redactTermsHeadline(s).text, null, `must redact: ${s}`);
  }
});

test("colon-led naming dies but 'charterers option' survives", () => {
  assert.equal(redactTermsHeadline("chrtrs: Glencore").text, null);
  assert.equal(redactTermsHeadline("owners: Oldendorff").text, null);
  assert.equal(redactTermsHeadline("Charterers: Cargill").text, null);
  // molco — a commercial term, not a name. Losing it is a false positive.
  const molco = redactTermsHeadline("5% molco, charterers option");
  assert.equal(molco.text, "5% molco, charterers option");
});

test("mixed line: toxic clause drops, clean clauses keep their order", () => {
  const r = redactTermsHeadline("rate 12.50 fio, 2.5% commission, laycan 1-5 aug");
  assert.equal(r.text, "rate 12.50 fio, laycan 1-5 aug");
  assert.deepEqual(r.redacted, ["commission"]);
});

test("clean commercial terms pass through untouched", () => {
  for (const s of ["12.50 1/5 aug, fio, 30k shinc", "5% molco", "laycan 1-5 aug, 3.75k per day demurrage",
    "fiospt, 1-1 safe berth", "ages 10 yrs max, gearless"]) {
    const r = redactTermsHeadline(s);
    assert.equal(r.text, s, `false positive on: ${s} (got ${JSON.stringify(r)})`);
    assert.deepEqual(r.redacted, []);
  }
});

test("emails are token-redacted in place; clause survives", () => {
  const r = redactTermsHeadline("fio, contact ops@example-chartering.com for details");
  assert.equal(r.text, "fio, contact [redacted] for details");
  assert.ok(r.redacted.includes("email"));
});

test("international phones redact; dates and rates do not", () => {
  const phone = redactTermsHeadline("call +41 22 555 12 34, fio");
  assert.equal(phone.text, "call [redacted], fio"); // number gone, real words kept
  const kw = redactTermsHeadline("tel +41 22 555 12 34, fio");
  assert.equal(kw.text, "fio"); // a keyword-led span is pure debris → dropped
  // a bare date is not a phone number
  const date = redactTermsHeadline("laycan 01/08/2026, fio");
  assert.equal(date.text, "laycan 01/08/2026, fio");
  assert.deepEqual(date.redacted, []);
});

test("a clause that is only contact debris drops instead of showing '[redacted]'", () => {
  const r = redactTermsHeadline("12.50 fio, ops@example.com");
  assert.equal(r.text, "12.50 fio");
});

test("unconstrained input is capped at HEADLINE_MAX_CHARS", () => {
  const long = "clean term ".repeat(40).trim();
  const r = redactTermsHeadline(long);
  assert.ok(r.text!.length <= HEADLINE_MAX_CHARS, `${r.text!.length} > ${HEADLINE_MAX_CHARS}`);
  assert.ok(r.text!.endsWith("…"));
  assert.ok(!r.text!.slice(0, -1).endsWith("clea")); // word boundary respected when a space exists
  // a single 500-char token: capped mid-token (documented) — ugly, never over-long
  const token = redactTermsHeadline("x".repeat(500));
  assert.equal(token.text!.length, HEADLINE_MAX_CHARS);
  assert.ok(token.text!.endsWith("…"));
});

test("the release wall: fixtureToMarketRow never emits raw terms.text", () => {
  const f = {
    imo: 9439566, detected_vessel: { name: "TEST VESSEL", dwt: 82000 },
    rate: { value: 12.5, unit: "$/mt", currency: "USD" },
    terms: { text: "12.50 1/5 aug, 3.75% ttl comm, acct Cargill", load_port: "santos", disch_port: "qingdao", laycan_from: "2026-08-01" },
    fixed_on: "2026-07-20",
  };
  const row = fixtureToMarketRow(f)!;
  const headline = row.fields.terms_headline as string | null;
  assert.ok(headline == null || !/comm|cargill/i.test(headline), `leak: ${headline}`);
  assert.equal(headline, "12.50 1/5 aug");
});

const rowFor = (text: string) =>
  fixtureToMarketRow({
    imo: 9439566, detected_vessel: { name: "TEST VESSEL", dwt: 82000 },
    rate: { value: 12.5, unit: "$/mt", currency: "USD" },
    terms: { text, load_port: "santos", disch_port: "qingdao", laycan_from: "2026-08-01" },
    fixed_on: "2026-07-20",
  })!;

test("the release wall: a FULLY rejected headline stays null — no raw fallback", () => {
  /*
   * The branch that matters most, and the one nothing covered.
   *
   * The existing wall test uses a fixture the redactor only PARTIALLY strips
   * ("12.50 1/5 aug"), so the null-return path was never exercised. That made
   * this one-line bypass invisible:
   *
   *     terms_headline: redactTermsHeadline(terms.text ?? null).text ?? (terms.text ?? null)
   *
   * It leaks exactly the inputs the wall rejected OUTRIGHT — i.e. the most
   * sensitive ones. `redactTermsHeadline("chrtrs: Glencore").text` is null, so
   * under that fallback the counterparty's name reaches
   * market_fixtures.terms_headline verbatim, for every tenant on the shared
   * plane.
   */
  for (const text of [
    "chrtrs: Glencore",
    "owners: Oldendorff",
    "3.75% ttl comm + 1.25 addcomm, acct Cargill",
    "acct Cargill",
  ]) {
    assert.equal(
      rowFor(text).fields.terms_headline,
      null,
      `a headline the wall rejects entirely must be dropped, not passed through: ${text}`,
    );
  }
});

test("the release wall guards the ROW, not one field", () => {
  /*
   * The assertion above reads `terms_headline` and nothing else, so ANY new
   * field on this mapper carrying `terms.text` is unguarded by construction —
   * adding `terms_note: terms.text` beside the redacted one is green.
   * `assertNoContributorFields` does not help: it screens contributor columns,
   * not free text.
   *
   * This walks the whole emitted row instead. It cannot see fields that do not
   * exist yet either, but it fails the moment one carries the raw string.
   */
  const secret = "3.75% ttl comm, acct Cargill, chrtrs: Glencore";
  const row = rowFor(secret);
  const seen = JSON.stringify(row.fields);
  for (const needle of ["Cargill", "Glencore", "ttl comm", "3.75%"]) {
    assert.ok(
      !seen.includes(needle),
      `\`${needle}\` reached the shared plane through some field of the market row: ${seen}`,
    );
  }
});

// ---------- round-1 bounty regressions ----------

test("plural and misspelled commissions die: comms, commision, commisions", () => {
  for (const s of ["ws 50, ttl comms 3.75 pct, 1-5 aug", "12.50 fio, 2.5% comms, laycan 1-5 aug",
    "2.5% commision", "2.5% commisions", "less 2.5 comms"]) {
    const r = redactTermsHeadline(s);
    assert.ok(!/comms?i?s?i?o?n?s?|comms\b/i.test(r.text ?? ""), `leak via ${s}: ${r.text}`);
    assert.ok(r.redacted.length > 0, s);
  }
  assert.equal(redactTermsHeadline("2.5% commision").text, null);
});

test("severed payload: a bare marker's NEXT clause drops with it", () => {
  assert.equal(redactTermsHeadline("12.50 fio, acct, Cargill").text, "12.50 fio");
  assert.equal(redactTermsHeadline("a/c, Bunge, 12.50 fio").text, "12.50 fio");
  assert.equal(redactTermsHeadline("address comm, 1.25 pct, fio").text, "fio");
  // a marker with its payload inline does NOT carry — the next clean clause survives
  assert.equal(redactTermsHeadline("acct Cargill, 12.50 fio").text, "12.50 fio");
});

test("legitimate 'account of' / 'care of' survive; capitalised beneficiaries die", () => {
  for (const s of ["off hire on account of weather", "rates take into account holidays",
    "stevedores take care of cargo"]) {
    const r = redactTermsHeadline(s);
    assert.equal(r.text, s, `false positive on: ${s}`);
  }
  for (const s of ["accts Cargill", "account of ADM", "care of Vitol", "ACCT BUNGE"]) {
    assert.equal(redactTermsHeadline(s).text, null, `must redact: ${s}`);
  }
});

test("the phone keyword is consumed — no 'tel: [redacted]' debris", () => {
  const r = redactTermsHeadline("12.50 fio, tel: +41 22 555 12 34");
  assert.equal(r.text, "12.50 fio");
});

test("CJK/fullwidth clause separators split like ASCII ones", () => {
  const r = redactTermsHeadline("12.50 fio，2.5% comm");
  assert.equal(r.text, "12.50 fio");
  assert.ok(r.redacted.includes("commission"));
});

test("the keyword-phone regex is linear on whitespace-run input (was a cron-stalling ReDoS)", () => {
  const evil = "tel:" + " ".repeat(8192);
  const t0 = performance.now();
  redactTermsHeadline(evil);
  const ms = performance.now() - t0;
  assert.ok(ms < 500, `took ${ms.toFixed(1)}ms — quadratic backtracking is back`);
});

// ---------- round-2 bounty regressions ----------

test("LOWERCASE beneficiary payloads die (the round-2 HIGH: fix over-corrected)", () => {
  for (const s of ["acct cargill", "a/c bunge", "c/o vitol"]) {
    assert.equal(redactTermsHeadline(s).text, null, `leak: ${s}`);
  }
  // end-to-end through the real release channel
  const row = fixtureToMarketRow({
    imo: 9439566, detected_vessel: { name: "TEST VESSEL", dwt: 82000 },
    rate: { value: 12.5, unit: "$/mt", currency: "USD" },
    terms: { text: "12.50 1/5 aug, 3.75% ttl comm, acct cargill", load_port: "santos", disch_port: "qingdao", laycan_from: "2026-08-01" },
    fixed_on: "2026-07-20",
  })!;
  assert.equal(row.fields.terms_headline, "12.50 1/5 aug");
});

test("severed GENERIC markers carry too: 'account of, Cargill' / 'care of, Vitol'", () => {
  assert.equal(redactTermsHeadline("account of, Cargill").text, null);
  assert.equal(redactTermsHeadline("care of, Vitol").text, null);
  assert.equal(redactTermsHeadline("for the account of, Cofco, 12.50 fio").text, "12.50 fio");
});

test("chained bare markers: 'comm, acct, Cargill' leaves nothing", () => {
  assert.equal(redactTermsHeadline("comm, acct, Cargill").text, null);
});

test("the email regex is linear on unbroken alnum runs (second ReDoS, pre-existing)", () => {
  const evil = "tel " + "7".repeat(65536);
  const t0 = performance.now();
  redactTermsHeadline(evil);
  const ms = performance.now() - t0;
  assert.ok(ms < 500, `took ${ms.toFixed(1)}ms — quadratic backtracking is back`);
});

test("emails still redact after the ReDoS fix (function kept, not just defused)", () => {
  const r = redactTermsHeadline("fio, contact ops@example-chartering.com for details");
  assert.equal(r.text, "fio, contact [redacted] for details");
});

// ---------- round-3 bounty regressions ----------

test("punctuation-armed explicit markers die: a/c. c/o: A/C. a/c-", () => {
  for (const s of ["a/c. bunge", "c/o: vitol", "a/c-bunge", "acct. cargill"]) {
    assert.equal(redactTermsHeadline(s).text, null, `leak: ${s}`);
  }
  assert.equal(redactTermsHeadline("A/C. BUNGE, 12.50 fio").text, "12.50 fio");
  // embedded tokens are still protected — \b does the work
  const r = redactTermsHeadline("a/cargo handling note");
  assert.equal(r.text, "a/cargo handling note");
});

// ---------- round-4 bounty regressions ----------

test("dash-terminated bare markers carry: 'a/c-, Bunge' leaks nothing (round-4)", () => {
  for (const s of ["a/c-, Bunge", "acct-, Cargill", "c/o-, Vitol", "a/c.., Bunge"]) {
    assert.equal(redactTermsHeadline(s).text, null, `leak: ${s}`);
  }
  assert.equal(redactTermsHeadline("12.50 fio, a/c-, Bunge").text, "12.50 fio");
  // end-to-end: the wall must not LAUNDER a toxic line into a clean-looking one
  const row = fixtureToMarketRow({
    imo: 9439566, detected_vessel: { name: "TEST VESSEL", dwt: 82000 },
    rate: { value: 12.5, unit: "$/mt", currency: "USD" },
    terms: { text: "12.50 fio, a/c-, Bunge", load_port: "santos", disch_port: "qingdao", laycan_from: "2026-08-01" },
    fixed_on: "2026-07-20",
  })!;
  assert.equal(row.fields.terms_headline, "12.50 fio");
});

test("doubled punctuation and spaced slashes die too", () => {
  assert.equal(redactTermsHeadline("a/c..bunge").text, null);
  assert.equal(redactTermsHeadline("a / c bunge").text, null);
  assert.equal(redactTermsHeadline("c / o vitol").text, null);
  // 'a / cargo' is protected — \b after the c
  const r = redactTermsHeadline("a / cargo handling note");
  assert.equal(r.text, "a / cargo handling note");
});
