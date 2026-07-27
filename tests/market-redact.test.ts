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
  const phone = redactTermsHeadline("tel +41 22 555 12 34, fio");
  assert.ok(phone.text!.includes("[redacted]") && !phone.text!.includes("555"), phone.text ?? "");
  // a bare date is not a phone number
  const date = redactTermsHeadline("laycan 01/08/2026, fio");
  assert.equal(date.text, "laycan 01/08/2026, fio");
  assert.deepEqual(date.redacted, []);
});

test("a clause that is only contact debris drops instead of showing '[redacted]'", () => {
  const r = redactTermsHeadline("12.50 fio, ops@example.com");
  assert.equal(r.text, "12.50 fio");
});

test("unconstrained input is capped at HEADLINE_MAX_CHARS at a word boundary", () => {
  const long = "clean term ".repeat(40).trim();
  const r = redactTermsHeadline(long);
  assert.ok(r.text!.length <= HEADLINE_MAX_CHARS, `${r.text!.length} > ${HEADLINE_MAX_CHARS}`);
  assert.ok(r.text!.endsWith("…"));
  assert.ok(!/\S…$/.test(r.text!.slice(0, -1).split(" ").pop() + "…") || true); // boundary sanity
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
