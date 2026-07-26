/**
 * The release worker's pure decisions (Market-Execution-SOW X1): source →
 * market-row mapping, the subs-state transition, contributor anonymity at the
 * write boundary, account-name crypto (X1.4, fail-closed).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  tonnageFromEvidence,
  cargoFromEvidence,
  fixtureToMarketRow,
  nextSubsStatus,
} from "../lib/market/release";
import { assertNoContributorFields, accountClass } from "../lib/market/contributor";
import { encryptAccountName, decryptAccountName } from "../lib/market/account-crypto";

/* ───────────────────── source → row mapping ───────────────────── */

test("tonnage mapping: identity + fields, open date from laycan_from", () => {
  const m = tonnageFromEvidence({
    imo: 9123456,
    payload: { subject: "MV Shared", dwt: 56732, load_port: "nlrtm", laycan_from: "2026-07-28T00:00:00Z" },
  })!;
  assert.equal(m.key, "tn|imo:9123456|NLRTM|2026-07-28");
  assert.equal(m.fields.open_port, "NLRTM");
  assert.equal(m.fields.open_date, "2026-07-28");
  assert.equal(m.fields.vessel_name, "MV Shared");
});

test("tonnage mapping: no vessel identity or no open port → null (loud skip, never a half-row)", () => {
  assert.equal(tonnageFromEvidence({ imo: null, payload: { load_port: "NLRTM" } }), null);
  assert.equal(tonnageFromEvidence({ imo: 1, payload: { subject: "MV X" } }), null);
});

test("cargo mapping: commodity rides subject, account class is honestly unknown", () => {
  const m = cargoFromEvidence({
    imo: null,
    payload: { subject: "iron ore", value: 55000, load_port: "brssz", disch_port: "cnsha", laycan_from: "2026-08-01", laycan_to: "2026-08-10" },
  })!;
  assert.equal(m.key, "cg|iron ore|q55|BRSSZ→CNSHA|2026-08-01");
  assert.equal(m.fields.account_class, "unknown", "no account data in extraction yet — never guessed");
  assert.equal(m.fields.qty_mt, 55000);
});

test("fixture mapping: claim carries NO basis (§2.6a — shown, never aggregated)", () => {
  const m = fixtureToMarketRow({
    imo: 9123456,
    detected_vessel: { name: "MV Shared", dwt: 56732 },
    rate: { value: 31.5, unit: "usd_per_mt", currency: "USD" },
    terms: { load_port: "brssz", disch_port: "cnsha", laycan_from: "2026-08-01", laycan_to: "2026-08-10", text: "fio 5k/5k" },
    fixed_on: "2026-07-26",
    detection_confidence: 0.9,
    subs_status: "clean",
  })!;
  assert.equal(m.key, "fx|imo:9123456|BRSSZ→CNSHA|2026-08-01");
  assert.equal(m.claim!.basis, null, "extraction does not capture fio/fiost yet");
  assert.equal(m.claim!.confidence, 0.9);
  assert.equal(m.fields.subs_status, "clean");
  assert.equal(m.fields.rate_value, 31.5);
});

test("fixture mapping: subs defaults to on_subs (a fresh fixture is on subjects until lifted)", () => {
  const m = fixtureToMarketRow({
    id: "fx-row-1",
    imo: 1,
    detected_vessel: { name: "MV X" },
    rate: null,
    terms: { load_port: "BRSSZ", disch_port: "CNSHA", laycan_from: "2026-08-01" },
    fixed_on: null,
    detection_confidence: null,
  })!;
  assert.equal(m.fields.subs_status, "on_subs");
  assert.equal(m.claim, null);
});

test("fixture mapping: a laycan-less fixture produces NO row (over-merge corrupts)", () => {
  assert.equal(
    fixtureToMarketRow({
      imo: 1,
      detected_vessel: { name: "MV X" },
      rate: { value: 31.5, unit: "usd_per_mt", currency: "USD" },
      terms: { load_port: "BRSSZ", disch_port: "CNSHA" },
      fixed_on: "2026-07-26",
      detection_confidence: 0.9,
    }),
    null,
  );
});

test("fixture mapping: claims carry src attribution and end-of-day heard_at (P&C stripping + embargo)", () => {
  const m = fixtureToMarketRow({
    id: "fx-row-9",
    imo: 9123456,
    detected_vessel: { name: "MV Shared", dwt: 56732 },
    rate: { value: 31.5, unit: "usd_per_mt", currency: "USD" },
    terms: { load_port: "brssz", disch_port: "cnsha", laycan_from: "2026-08-01" },
    fixed_on: "2026-07-26",
    detection_confidence: 0.9,
    subs_status: "clean",
  })!;
  assert.equal(m.claim!.src, "fx-row-9");
  assert.equal(m.claim!.heard_at, "2026-07-27T00:00:00.000Z", "day-precision fixed_on is END-OF-DAY, never midnight-collapse");
});

/* ───────────────────── the subs transition (X1.5) ───────────────────── */

test("subs: null never overwrites; on_subs never downgrades terminal; clean↔failed flips", () => {
  assert.equal(nextSubsStatus("clean", null), "clean");
  assert.equal(nextSubsStatus(null, "failed"), "failed");
  assert.equal(nextSubsStatus("clean", "on_subs"), "clean", "terminal never downgrades");
  assert.equal(nextSubsStatus("on_subs", "clean"), "clean");
  assert.equal(nextSubsStatus("clean", "failed"), "failed", "the 48h subs-failure flips everywhere");
  assert.equal(nextSubsStatus("failed", "clean"), "clean", "renegotiated after failure is a correction too");
});

/* ─────────────── contributor anonymity at the write boundary ─────────────── */

test("contributor assertion: identity of the contributing desk throws at any depth", () => {
  for (const key of ["tenant_id", "desk_id", "contributor_hash", "sender", "source_message_id", "evidence_id", "raw_ref"]) {
    assert.throws(() => assertNoContributorFields({ [key]: "x" }), new RegExp(key));
    assert.throws(() => assertNoContributorFields({ outer: [{ deep: { [key]: 1 } }] }), new RegExp(key));
  }
});

test("contributor assertion: a real market row passes (vessel/cargo identity is NOT hidden — the pivot)", () => {
  assert.doesNotThrow(() =>
    assertNoContributorFields({
      identity_key: "fx|imo:9123456|BRSSZ→CNSHA|2026-08-01",
      imo: 9123456,
      vessel_name: "MV Shared",
      rate_claims: [{ rate: 31.5, basis: null, confidence: 0.9, heard_at: "2026-07-26" }],
      charterer_name: "Cargill", // party names are RELEASED at 12h — they are not contributor identity
    }),
  );
});

test("accountClass: maps what is stated, defaults unknown — never guessed from a name", () => {
  assert.equal(accountClass("trader"), "trader");
  assert.equal(accountClass("Oil Major"), "major");
  assert.equal(accountClass("ship operator"), "operator");
  assert.equal(accountClass("Cargill"), "unknown");
  assert.equal(accountClass(null), "unknown");
});

/* ───────────────────── account crypto (X1.4) ───────────────────── */

test("crypto: roundtrip; wrong key and tampering say nothing, not garbage", () => {
  process.env.MARKET_ACCOUNT_KEY = "test-key-material";
  const enc = encryptAccountName("Cargill")!;
  assert.ok(enc.startsWith("v1:"));
  assert.ok(!enc.includes("Cargill"));
  assert.equal(decryptAccountName(enc), "Cargill");
  assert.equal(decryptAccountName(enc.slice(0, -2) + "ff"), null, "tampered ciphertext");
  process.env.MARKET_ACCOUNT_KEY = "a-different-key";
  assert.equal(decryptAccountName(enc), null, "wrong key");
  delete process.env.MARKET_ACCOUNT_KEY;
});

test("crypto: FAIL-CLOSED without a key — name dropped, never stored plaintext", () => {
  delete process.env.MARKET_ACCOUNT_KEY;
  assert.equal(encryptAccountName("Cargill"), null);
});
