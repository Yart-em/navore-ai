/**
 * The desk-visibility coarsening unit — tests must include the ATTACK, not
 * just the happy path (HANDOFF 2026-07-26 requirement 8):
 * two-signal differencing, below-floor sets, single-row sets, identical
 * values, mixed cells/currencies, and the boundary assertion.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  coarsenSiblingRows,
  assertNoIdentityFields,
  SIBLING_SIGNAL_LABEL,
  HARD_MIN_ROWS,
  MIN_BAND_REL_HALF_WIDTH,
  type SiblingRow,
} from "../lib/desk/coarsen";

const NOW = new Date("2026-07-26T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

function row(value: number, over: Partial<SiblingRow> = {}): SiblingRow {
  return {
    market_cell_id: 7,
    value,
    unit: "$/day",
    currency: "USD",
    observed_at: daysAgo(2),
    // raw sibling rows carry identity — the unit must consume, never emit it
    counterparty: "Oldendorff",
    vessel_name: "MV SIBLING SECRET",
    imo: 9123456,
    desk_id: "desk-B",
    tenant_id: "tenant-1",
    ...over,
  };
}

/* ─────────────────────────── the floor ─────────────────────────── */

test("floor: a below-floor set returns null — nothing, never a hint", () => {
  const rows = [row(33), row(33.4), row(33.1)];
  assert.equal(coarsenSiblingRows(rows, { now: NOW, minRows: 5 }), null);
});

test("floor: a single-row set returns null even when min_rows is configured to 1", () => {
  assert.equal(coarsenSiblingRows([row(33)], { now: NOW, minRows: 1 }), null);
  assert.equal(coarsenSiblingRows([row(33)], { now: NOW, minRows: 0 }), null);
  assert.ok(HARD_MIN_ROWS >= 2, "the hard floor can never drop below 2");
});

test("floor: exactly-at-floor emits", () => {
  const s = coarsenSiblingRows([row(33), row(34)], { now: NOW, minRows: 2 });
  assert.ok(s);
  assert.equal(s.n_rows, 2);
});

/* ─────────────────────── bands, never points ─────────────────────── */

test("bands: a cluster of near-identical values still widens ≥ ±3% of the midpoint", () => {
  const s = coarsenSiblingRows([row(33.0), row(33.05), row(33.1)], { now: NOW, minRows: 2 })!;
  assert.ok(s.band_low < 33.0, "band must not touch the cluster low");
  assert.ok(s.band_high > 33.1, "band must not touch the cluster high");
  const relWidth = (s.band_high - s.band_low) / 33.05;
  assert.ok(
    relWidth >= 2 * MIN_BAND_REL_HALF_WIDTH - 1e-9,
    `band too tight: ${s.band_low}–${s.band_high}`,
  );
});

test("bands: IDENTICAL values never emit a point ($33.00–33.00 hands over the number)", () => {
  const s = coarsenSiblingRows([row(33), row(33), row(33)], { now: NOW, minRows: 2 })!;
  assert.ok(s.band_high > s.band_low, "identical inputs must still produce a band");
  assert.ok(s.band_low < 33 && s.band_high > 33);
});

test("bands: a genuinely spread set keeps its true range (widened only to the 3% rule)", () => {
  const s = coarsenSiblingRows([row(20), row(40), row(31)], { now: NOW, minRows: 2 })!;
  assert.ok(s.band_low <= 20 && s.band_high >= 40, "true values stay inside the band");
  assert.equal(s.band_low, 20);
  assert.equal(s.band_high, 40);
});

/* ──────────────── one cell, one unit, one currency ──────────────── */

test("mixed cells are rejected outright (differencing defence, structural half)", () => {
  const rows = [row(33), row(33.2, { market_cell_id: 8 })];
  assert.equal(coarsenSiblingRows(rows, { now: NOW, minRows: 2 }), null);
});

test("mixed currencies are rejected outright", () => {
  const rows = [row(33), row(33.2, { currency: "EUR" })];
  assert.equal(coarsenSiblingRows(rows, { now: NOW, minRows: 2 }), null);
});

test("mixed units are rejected outright (null vs set counts as mixed)", () => {
  const rows = [row(33), row(33.2, { unit: null })];
  assert.equal(coarsenSiblingRows(rows, { now: NOW, minRows: 2 }), null);
});

/* ────────────────── the two-signal differencing attack ────────────────── */

test("attack: overlapping sets differing by one row cannot recover that row", () => {
  // Sibling rows are 33.0, 33.1, 33.2. The attacker queries the aggregate of
  // all three and of the first two; differencing two POINT aggregates would
  // recover 33.2 exactly. Bands must make the recovery a range, not a number:
  // the target value sits inside BOTH bands, so neither signal isolates it.
  const full = coarsenSiblingRows([row(33.0), row(33.1), row(33.2)], { now: NOW, minRows: 2 })!;
  const minusOne = coarsenSiblingRows([row(33.0), row(33.1)], { now: NOW, minRows: 2 })!;
  const target = 33.2;
  assert.ok(full.band_low <= target && target <= full.band_high, "target hidden inside full band");
  assert.ok(minusOne.band_low <= target && target <= minusOne.band_high, "target not excluded by the reduced band");
  // And the bands are wide enough that midpoint subtraction yields a spread,
  // not a point: each band is at least ±3% of its midpoint.
  for (const s of [full, minusOne]) {
    const mid = (s.band_low + s.band_high) / 2;
    assert.ok((s.band_high - s.band_low) / mid >= 0.059, `band too tight to survive differencing: ${s.band_low}–${s.band_high}`);
  }
});

/* ──────────────────────── coarse recency ──────────────────────── */

test("recency: newest row buckets coarsely, never a timestamp", () => {
  const at = (n: number) => coarsenSiblingRows(
    [row(33, { observed_at: daysAgo(n) }), row(34, { observed_at: daysAgo(n) })],
    { now: NOW, minRows: 2 },
  )!.recency;
  assert.equal(at(3), "this week");
  assert.equal(at(10), "last week");
  assert.equal(at(25), "this month");
  assert.equal(at(100), "older");

  const s = coarsenSiblingRows([row(33), row(34)], { now: NOW, minRows: 2 })!;
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(JSON.stringify(s)), "no ISO timestamp anywhere in the output");
});

/* ──────────────────────── the label ──────────────────────── */

test("label: de-identified, never claims anonymity", () => {
  const s = coarsenSiblingRows([row(33), row(34)], { now: NOW, minRows: 2 })!;
  assert.equal(s.label, SIBLING_SIGNAL_LABEL);
  assert.ok(!/anon/i.test(s.label), "within a 2–5 desk firm 'anonymous' would be a lie");
});

/* ──────────────────── the boundary assertion ──────────────────── */

test("boundary: identity keys throw, at any depth", () => {
  for (const key of ["counterparty", "vessel_name", "imo", "desk_id", "tenant_id"]) {
    assert.throws(() => assertNoIdentityFields({ [key]: "x" }), new RegExp(key));
    assert.throws(() => assertNoIdentityFields({ outer: [{ nested: { [key]: 1 } }] }), new RegExp(key));
  }
});

test("boundary: a clean coarsened payload passes", () => {
  const s = coarsenSiblingRows([row(33), row(34)], { now: NOW, minRows: 2 })!;
  assert.doesNotThrow(() => assertNoIdentityFields({ signals: [s], note: "ok" }));
});

/* ──────────────────────── purity ──────────────────────── */

test("pure: same inputs, same output; no Date objects leak into the payload", () => {
  const rows = [row(33), row(34.5), row(32)];
  const a = coarsenSiblingRows(rows, { now: NOW, minRows: 2 });
  const b = coarsenSiblingRows(rows, { now: new Date(NOW.getTime()), minRows: 2 });
  assert.deepEqual(a, b);
  assert.ok(!JSON.stringify(a).includes("T12:00"), "no clock artifacts in the output");
});

test("junk values reject the whole signal rather than poisoning the band", () => {
  assert.equal(coarsenSiblingRows([row(33), row(NaN)], { now: NOW, minRows: 2 }), null);
  assert.equal(coarsenSiblingRows([row(33), row(Infinity)], { now: NOW, minRows: 2 }), null);
});
