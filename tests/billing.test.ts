/**
 * Commission ledger tests (SOW F13): the money math is exact, always.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { accrueCommission, applyCredit, buildInvoice, invoiceBalance } from "../lib/billing/ledger";

test("accrual = freight × brokerage, rounded half-up to cents, no basis no accrual", () => {
  const a = accrueCommission({ id: "f1", freight_usd: 1633000, brokerage_pct: 1.25 });
  assert.equal(a!.amount_usd, 20412.5);
  assert.equal(accrueCommission({ id: "f2", freight_usd: null, brokerage_pct: 1.25 }), null);
  assert.equal(accrueCommission({ id: "f3", freight_usd: 100, brokerage_pct: 0 }), null);
});

test("invoice totals exactly the sum of accruals", () => {
  const inv = buildInvoice(
    [
      { id: "a", amount_usd: 20412.5 },
      { id: "b", amount_usd: 18750.25 },
    ],
    "INV-1",
  );
  assert.equal(inv.amount_usd, 39162.75);
  assert.throws(() => buildInvoice([], "INV-X"), /zero accruals/);
});

test("invoice balance: payments and credits reduce outstanding; voids reverse", () => {
  const rows = [
    { kind: "invoice", amount_usd: 1000, invoice_ref: "INV-1" },
    { kind: "payment", amount_usd: 400, invoice_ref: "INV-1" },
    { kind: "credit", amount_usd: 200, invoice_ref: "INV-1" },
    { kind: "invoice", amount_usd: 2000, invoice_ref: "INV-2" },
  ];
  const b1 = invoiceBalance(rows, "INV-1");
  assert.equal(b1.invoiced, 1000);
  assert.equal(b1.outstanding, 400);
  const b2 = invoiceBalance(rows, "INV-2");
  assert.equal(b2.outstanding, 2000);
  const voided = invoiceBalance([...rows, { kind: "void", amount_usd: 500, invoice_ref: "INV-1" }], "INV-1");
  assert.equal(voided.outstanding, -100);
});

test("phase B credit applies oldest-first and never over-applies", () => {
  const apps = applyCredit(500, [
    { invoice_ref: "INV-2", invoiced: 1000, paid: 0, credited: 0, outstanding: 1000 },
    { invoice_ref: "INV-1", invoiced: 300, paid: 0, credited: 0, outstanding: 300 },
    { invoice_ref: "INV-0", invoiced: 100, paid: 100, credited: 0, outstanding: 0 },
  ]);
  assert.deepEqual(apps, [
    { invoice_ref: "INV-1", applied: 300 },
    { invoice_ref: "INV-2", applied: 200 },
  ]);
});
