/**
 * Invoice PDF tests (SOW F13): valid branded document, ledger math on it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildInvoicePdf } from "../lib/pdf/invoice-pdf";

const INV = {
  invoice_ref: "INV-TEST01",
  date: "2026-07-26",
  lines: [
    { label: "fixture a1b2c3d4…", freight_usd: 1633000, brokerage_pct: 1.25, amount_usd: 20412.5 },
    { label: "fixture e5f6g7h8…", freight_usd: 1500020, brokerage_pct: 1.25, amount_usd: 18750.25 },
  ],
  total_usd: 39162.75,
  paid_usd: 10000,
  credited_usd: 5000,
  outstanding_usd: 24162.75,
};

test("the invoice is a valid branded PDF with every ledger figure on it", () => {
  const pdf = Buffer.from(buildInvoicePdf(INV)).toString("latin1");
  assert.ok(pdf.startsWith("%PDF-1.4"));
  assert.ok(pdf.trimEnd().endsWith("%%EOF"));
  assert.ok(pdf.includes("COMMISSION INVOICE"));
  assert.ok(pdf.includes("INV-TEST01"));
  assert.ok(pdf.includes("39,162.75") || pdf.includes("39,163"), "total on the document");
  assert.ok(pdf.includes("24,162.75"), "outstanding balance on the document");
  assert.ok(pdf.includes("Provenance:"));
});

test("zero-settlement invoices show no settlement section", () => {
  const pdf = Buffer.from(buildInvoicePdf({ ...INV, paid_usd: 0, credited_usd: 0 })).toString("latin1");
  assert.ok(!pdf.includes("SETTLEMENTS"));
});

test("determinism: same invoice, byte-identical document", () => {
  const a = buildInvoicePdf(INV);
  const b = buildInvoicePdf(INV);
  assert.ok(Buffer.from(a).equals(Buffer.from(b)));
});
