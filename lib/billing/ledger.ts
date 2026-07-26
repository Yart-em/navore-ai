/**
 * Commission/billing ledger (SOW F13): deterministic money math, append-only.
 *
 * Phase A: commission accrues per fixture (freight × brokerage), invoices
 * group accruals, payments settle. Phase B: subscription fees credit future
 * commission invoices. Voids are reversal rows — the ledger never deletes.
 */

export interface LedgerRow {
  kind: "accrual" | "invoice" | "payment" | "credit" | "void";
  amount_usd: number;
  fixture_id?: string | null;
  invoice_ref?: string | null;
  basis?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export interface FixtureForAccrual {
  id: string;
  freight_usd?: number | null;
  brokerage_pct?: number | null;
}

/** Commission accrual for one fixture. Round half-up to cents, deterministic. */
export function accrueCommission(f: FixtureForAccrual): LedgerRow | null {
  if (!f.freight_usd || !f.brokerage_pct) return null; // no basis, no accrual — never invent one
  const amount = Math.round(f.freight_usd * (f.brokerage_pct / 100) * 100) / 100;
  if (amount <= 0) return null;
  return {
    kind: "accrual",
    amount_usd: amount,
    fixture_id: f.id,
    basis: { freight_usd: f.freight_usd, brokerage_pct: f.brokerage_pct, fixture_ref: f.id },
  };
}

/** Group posted accruals into an invoice (negative-free: invoice = Σ accruals). */
export function buildInvoice(accruals: { id: string; amount_usd: number }[], invoiceRef: string): LedgerRow {
  if (!accruals.length) throw new Error("cannot invoice zero accruals");
  const total = Math.round(accruals.reduce((a, r) => a + r.amount_usd, 0) * 100) / 100;
  return { kind: "invoice", amount_usd: total, invoice_ref: invoiceRef, meta: { accrual_ids: accruals.map((a) => a.id) } };
}

export interface InvoiceBalance {
  invoice_ref: string;
  invoiced: number;
  paid: number;
  credited: number;
  outstanding: number;
}

/** Settle state of one invoice: payments and credits reduce what's owed. */
export function invoiceBalance(rows: { kind: string; amount_usd: number; invoice_ref?: string | null }[], invoiceRef: string): InvoiceBalance {
  let invoiced = 0;
  let paid = 0;
  let credited = 0;
  for (const r of rows) {
    if (r.invoice_ref !== invoiceRef) continue;
    if (r.kind === "invoice") invoiced += r.amount_usd;
    else if (r.kind === "payment") paid += r.amount_usd;
    else if (r.kind === "credit") credited += r.amount_usd;
    else if (r.kind === "void") invoiced -= r.amount_usd;
  }
  invoiced = Math.round(invoiced * 100) / 100;
  paid = Math.round(paid * 100) / 100;
  credited = Math.round(credited * 100) / 100;
  return { invoice_ref: invoiceRef, invoiced, paid, credited, outstanding: Math.round((invoiced - paid - credited) * 100) / 100 };
}

/**
 * Phase B commission credit: subscription fees paid deduct from the NEXT
 * invoice(s), oldest first. Returns the credit applications per invoice.
 */
export function applyCredit(
  creditUsd: number,
  openInvoices: InvoiceBalance[],
): { invoice_ref: string; applied: number }[] {
  const sorted = [...openInvoices].filter((i) => i.outstanding > 0).sort((a, b) => a.invoice_ref.localeCompare(b.invoice_ref));
  let left = creditUsd;
  const out: { invoice_ref: string; applied: number }[] = [];
  for (const inv of sorted) {
    if (left <= 0) break;
    const applied = Math.min(left, inv.outstanding);
    out.push({ invoice_ref: inv.invoice_ref, applied: Math.round(applied * 100) / 100 });
    left -= applied;
  }
  return out;
}
