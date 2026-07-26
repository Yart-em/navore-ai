/**
 * Commission invoice PDF (SOW F13 billing flow): the branded document from
 * the ledger — fixture lines with their commission basis, totals, settlements
 * applied, outstanding balance. Every number comes from commission_ledger,
 * never re-derived.
 */

import { A4, renderPdf, rightText, type PdfRule, type PdfText } from "./mini-pdf";

const fm = (n: number, d = 0) =>
  (isFinite(n) ? n : 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const $m = (n: number, d = 0) => (n < 0 ? "-$" : "$") + fm(Math.abs(n), d);
const COPPER: [number, number, number] = [0.8, 0.57, 0.4];

export interface InvoiceLine {
  label: string;
  freight_usd?: number | null;
  brokerage_pct?: number | null;
  amount_usd: number;
}

export interface InvoiceData {
  invoice_ref: string;
  date: string;
  lines: InvoiceLine[];
  total_usd: number;
  paid_usd: number;
  credited_usd: number;
  outstanding_usd: number;
}

export function buildInvoicePdf(inv: InvoiceData): Uint8Array {
  const texts: PdfText[] = [];
  const rules: PdfRule[] = [];
  const M = A4.MARGIN;
  const W = A4.W - 2 * M;
  let y = 56;

  texts.push({ x: M, y, text: "Navore.", size: 22, font: "bold", gray: 0.05 });
  texts.push({ x: M + 88, y, text: "COMMISSION INVOICE", size: 8.5, gray: 0.45 });
  texts.push(rightText(A4.W - M, y, inv.invoice_ref, { size: 9, font: "bold", gray: 0.1 }));
  y += 13;
  texts.push({ x: M, y, text: `Date: ${inv.date}`, size: 8.5, gray: 0.4 });
  y += 10;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 1, gray: 0.1 });

  // ---- lines
  y += 16;
  texts.push({ x: M, y, text: "COMMISSION LINES", size: 7.5, font: "bold", gray: 0.4 });
  y += 12;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 0.5, gray: 0.75 });
  y += 6;
  for (const line of inv.lines) {
    texts.push({ x: M, y, text: line.label, size: 8.5, gray: 0.2 });
    const basis = line.freight_usd != null && line.brokerage_pct != null
      ? `${$m(line.freight_usd)} × ${line.brokerage_pct}%`
      : "";
    texts.push(rightText(A4.W - M - 90, y, basis, { size: 8, gray: 0.45 }));
    texts.push(rightText(A4.W - M, y, $m(line.amount_usd), { size: 8.5, gray: 0.1 }));
    y += 12;
  }
  rules.push({ x1: M, y1: y - 4, x2: M + W, y2: y - 4, width: 0.8, gray: 0.3 });
  y += 10;
  texts.push({ x: M, y, text: "Invoice total", size: 9, font: "bold", gray: 0.05 });
  texts.push(rightText(A4.W - M, y, $m(inv.total_usd), { size: 11, font: "bold", gray: 0.05 }));
  y += 20;

  if (inv.paid_usd > 0 || inv.credited_usd > 0) {
    texts.push({ x: M, y, text: "SETTLEMENTS", size: 7.5, font: "bold", gray: 0.4 });
    y += 12;
    if (inv.paid_usd > 0) {
      texts.push({ x: M, y, text: "Payments received", size: 8.5, gray: 0.2 });
      texts.push(rightText(A4.W - M, y, `-${$m(inv.paid_usd)}`, { size: 8.5, gray: 0.1 }));
      y += 12;
    }
    if (inv.credited_usd > 0) {
      texts.push({ x: M, y, text: "Commission credits (subscription fees)", size: 8.5, gray: 0.2 });
      texts.push(rightText(A4.W - M, y, `-${$m(inv.credited_usd)}`, { size: 8.5, gray: 0.1 }));
      y += 12;
    }
  }

  y = A4.H - 80;
  rules.push({ x1: M, y1: y, x2: M + W, y2: y, width: 0.8, gray: 0.2 });
  y += 14;
  texts.push({ x: M, y, text: "BALANCE DUE", size: 9, font: "bold", gray: 0.05 });
  texts.push(rightText(A4.W - M, y, $m(inv.outstanding_usd), { size: 13, font: "bold", rgb: COPPER }));
  y += 20;
  texts.push({
    x: M, y,
    text: "Provenance: every figure from the append-only commission ledger — accruals, invoice, payments and credits, nothing re-derived.",
    size: 7, gray: 0.5,
  });
  texts.push(rightText(A4.W - M, y, "navore.ai", { size: 7.5, font: "italic", rgb: COPPER }));

  return renderPdf(texts, rules);
}
