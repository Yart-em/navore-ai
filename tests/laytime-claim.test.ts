/**
 * Demurrage claim assembly tests (SOW F11 endgame): evidence-linked lines,
 * valid PDF, deterministic math.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { assembleClaim } from "../lib/engine/laytime/claim";
import { buildClaimPdf } from "../lib/pdf/claim-pdf";
import type { SoFEventWithRegion } from "../lib/pipeline/sof";

const ev = (at: string, type: SoFEventWithRegion["type"], note: string | null = null): SoFEventWithRegion => ({
  at, type, note, region: [0.1, 0.2, 0.4, 0.3], berth_seq: null,
});

const TERMS = {
  form: "gencon" as const,
  basis: "shinc" as const,
  rate_mt_day: 10000,
  turn_time_hours: 12,
  nor_tendered_at: "2026-07-20T08:00:00Z",
  demurrage_per_day: 10000,
  despatch_per_day: 4000,
};

test("the claim carries laytime math + terms summary + linked lines", () => {
  const claim = assembleClaim(TERMS, 30000, [
    ev("2026-07-20T08:00:00Z", "nor_tendered"),
    ev("2026-07-20T14:00:00Z", "berthed"),
    ev("2026-07-25T08:00:00Z", "completed"),
  ], { vessel: "MV ALICIA", port: "Santos" });
  assert.equal(claim.vessel, "MV ALICIA");
  assert.match(claim.terms_summary, /gencon · SHINC · 10000/);
  assert.equal(claim.laytime.used_hours, 108);
  assert.equal(claim.demurrage_usd, 15000); // 36 h over 72 h allowed
  assert.ok(claim.lines.length === claim.laytime.audit.length);
  assert.ok(claim.lines.some((l) => l.source_regions && l.source_regions.length > 0), "lines link to SoF regions");
});

test("the claim PDF is a valid branded artifact with the amount on it", () => {
  const claim = assembleClaim(TERMS, 30000, [
    ev("2026-07-20T08:00:00Z", "nor_tendered"),
    ev("2026-07-25T08:00:00Z", "completed"),
  ], { vessel: "MV ALICIA", port: "Santos" });
  const pdf = Buffer.from(buildClaimPdf(claim)).toString("latin1");
  assert.ok(pdf.startsWith("%PDF-1.4"));
  assert.ok(pdf.includes("Navore."));
  assert.ok(pdf.includes("DEMURRAGE"));
  assert.ok(pdf.includes("15,000"), "the demurrage amount is on the letter");
  assert.ok(pdf.includes("Provenance:"), "evidence summary rides along");
});

test("a despatch result prints DESPATCH, never a negative demurrage", () => {
  const claim = assembleClaim(TERMS, 30000, [
    ev("2026-07-20T08:00:00Z", "nor_tendered"),
    ev("2026-07-23T08:00:00Z", "completed"),
  ], {});
  assert.equal(claim.demurrage_usd, 0);
  assert.equal(claim.despatch_usd, 2000);
  const pdf = Buffer.from(buildClaimPdf(claim)).toString("latin1");
  assert.ok(pdf.includes("DESPATCH"));
});
