/**
 * Estimate PDF artifact tests (SOW F12): structure validity + content presence.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { estimate } from "../lib/engine/voyage-v2/compose";
import { alicia } from "../lib/engine/voyage-v2/fixtures";
import { buildEstimatePdf } from "../lib/pdf/estimate-pdf";
import { renderPdf } from "../lib/pdf/mini-pdf";

test("the artifact is a structurally valid one-page PDF", () => {
  const pdf = Buffer.from(buildEstimatePdf(estimate(alicia()))).toString("latin1");
  assert.ok(pdf.startsWith("%PDF-1.4\n"), "PDF header");
  assert.ok(pdf.includes("/Type /Page"), "has a page object");
  assert.ok(pdf.includes("/Count 1"), "exactly one page");
  assert.ok(pdf.trimEnd().endsWith("%%EOF"), "EOF marker");

  // xref offsets must point at real object headers — a broken xref is the
  // classic hand-rolled-PDF failure that only shows up in strict readers
  const xref = pdf.match(/xref\n0 8\n0000000000 65535 f \n((?:\d{10} 00000 n \n){7})/);
  assert.ok(xref, "xref table present");
  const offsets = xref![1].trim().split("\n").map((l) => parseInt(l.slice(0, 10), 10));
  offsets.forEach((off, i) => {
    assert.equal(pdf.slice(off, off + 5), `${i + 1} 0 o`, `object ${i + 1} at its xref offset`);
  });
});

test("the page carries the estimate's own numbers, not placeholder text", () => {
  const out = estimate(alicia());
  const pdf = Buffer.from(buildEstimatePdf(out)).toString("latin1");
  const tce = Math.round(out.modes.F.tce).toLocaleString("en-US");
  assert.ok(pdf.includes(tce), `TCE ${tce} on the page`);
  assert.ok(pdf.includes("Navore."), "wordmark");
  assert.ok(pdf.includes(out.engine_version), "engine stamp");
  assert.ok(pdf.includes("P&L"), "P&L section");
  assert.ok(pdf.includes("Provenance:"), "provenance summary (honesty survives the forward)");
  assert.ok(pdf.includes("ITINERARY"), "itinerary section");
});

test("renderPdf escapes text and never emits non-ASCII into the content stream", () => {
  const pdf = Buffer.from(renderPdf([{ x: 10, y: 10, text: "a(b)c\\d €50 → X −2%" }])).toString("latin1");
  assert.ok(pdf.includes("a\\(b\\)c\\\\d"), "parens and backslash escaped");
  assert.ok(!/[^\x00-\x7F]/.test(pdf), "content stream is 7-bit clean");
});

test("determinism: same estimate, byte-identical artifact", () => {
  const a = buildEstimatePdf(estimate(alicia()));
  const b = buildEstimatePdf(estimate(alicia()));
  assert.equal(Buffer.from(a).equals(Buffer.from(b)), true);
});
