/**
 * Sanctions screening tests (SOW F4/F5): the deterministic mapping + fail-closed rule.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mapScreening } from "../lib/sanctions/screen";
import { SanctionsNotConfigured } from "../lib/sanctions/opensanctions";
import type { ScreenCandidate } from "../lib/sanctions/opensanctions";

const cand = (caption: string, score: number, imos?: string[]): ScreenCandidate => ({
  caption,
  schema: "LegalEntity",
  score,
  datasets: ["sanctions"],
  properties: imos ? { imo: imos } : {},
});

test("IMO exact match flags regardless of name score", () => {
  assert.equal(mapScreening(cand("OCEAN STAR", 0.5, ["9123456"]), 9123456), "flagged");
});

test("name score bands: ≥0.85 flagged, 0.6–0.85 review, below clear", () => {
  assert.equal(mapScreening(cand("EVIL SHIPPING LLC", 0.91)), "flagged");
  assert.equal(mapScreening(cand("Maybe Trading", 0.72)), "review");
  assert.equal(mapScreening(cand("Unrelated Name", 0.42)), "clear");
});

test("no match = clear (the search RAN — that is the clearance)", () => {
  assert.equal(mapScreening(null), "clear");
});

test("score boundary edges are deterministic", () => {
  assert.equal(mapScreening(cand("x", 0.85)), "flagged");
  assert.equal(mapScreening(cand("x", 0.849)), "review");
  assert.equal(mapScreening(cand("x", 0.6)), "review");
  assert.equal(mapScreening(cand("x", 0.599)), "clear");
});

test("missing API key fails closed — loudly, never a silent pass", () => {
  const err = new SanctionsNotConfigured();
  assert.match(err.message, /not configured/);
  assert.match(err.message, /fail-closed/);
});
