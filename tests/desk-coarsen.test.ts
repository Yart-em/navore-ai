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

test("bands: a spread set is contained, and its EDGES ARE NOT THE DATA", () => {
  // THIS TEST PINNED A LEAK. It asserted `band_low === 20` and
  // `band_high === 40` — i.e. that the printed endpoints ARE the lowest and
  // highest sibling rows, exactly. With `half = max(spreadHalf, 3% of mid)`
  // that held for every group whose relative spread cleared ~6%, which is the
  // ordinary case for freight, so two desks' actual numbers were published to
  // four decimals with `n_rows` saying how many rows lay between them.
  //
  // The band must CONTAIN the data and never coincide with it.
  const s = coarsenSiblingRows([row(20), row(40), row(31)], { now: NOW, minRows: 2 })!;
  assert.ok(s.band_low < 20, `band_low ${s.band_low} must sit strictly below the lowest row`);
  assert.ok(s.band_high > 40, `band_high ${s.band_high} must sit strictly above the highest row`);

  // And it must not be INVERTIBLE. Widening alone is not enough: a reader who
  // knows the formula recovers mid and half from the two edges, and then min
  // and max exactly. Quantisation is what bounds the precision — so the real
  // property is that many distinct inputs collapse onto far fewer bands.
  //
  // Asserted by scanning rather than by naming one colliding pair, because
  // which pairs collide depends on where they fall against the grid, and a
  // test pinned to one pair would pass for a reason unrelated to the guarantee.
  const bands = new Set<string>();
  let inputs = 0;
  for (let lo = 20; lo <= 30; lo += 1) {
    for (let hi = 35; hi <= 45; hi += 1) {
      const sig = coarsenSiblingRows([row(lo), row(hi)], { now: NOW, minRows: 2 })!;
      bands.add(`${sig.band_low}|${sig.band_high}`);
      inputs++;
      assert.ok(sig.band_low < lo && sig.band_high > hi, `[${lo},${hi}] must be contained`);
    }
  }
  assert.ok(
    bands.size * 3 < inputs,
    `precision must be bounded: ${inputs} distinct inputs printed ${bands.size} distinct bands`,
  );
});

test("bands: the across-turns differencing attack does not yield the arriving row", () => {
  // The band moves as rows arrive. If the edges tracked min/max exactly, a desk
  // watching two consecutive turns read the new value straight off the edge
  // that moved — no arithmetic required.
  const before = coarsenSiblingRows([row(30), row(40)], { now: NOW, minRows: 2 })!;
  const after = coarsenSiblingRows([row(30), row(40), row(55)], { now: NOW, minRows: 2 })!;
  assert.notEqual(after.band_high, 55, "the arriving value must not be an edge");
  assert.ok(after.band_high > 55, "though the band must still contain it");
  assert.ok(before.band_high < after.band_high, "and the band does widen, honestly");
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

test("a non-finite min_rows does not REMOVE the hard floor", () => {
  // `Math.trunc(NaN)` is NaN, `Math.max(2, NaN)` is NaN, and `1 < NaN` is
  // false — so a non-finite `minRows` did not fall back to the clamp, it
  // deleted it, and a SINGLE row was published as a ±3% band around its exact
  // value. The header promises "hard floor at >= 2 rows regardless of the
  // configured min_rows".
  //
  // Asserted HERE, at the unit, and not only through `lib/chat/siblings.ts`.
  // That caller now passes HARD_MIN_ROWS rather than NaN, so the two fixes
  // cover each other and neither is observable through the other — removing
  // this clamp alone left the sibling suite green. Redundancy is the right
  // design for a confidentiality floor; each layer still has to be pinned at
  // its own level.
  for (const bad of [Number.NaN, undefined as unknown as number, "5" as unknown as number]) {
    assert.equal(
      coarsenSiblingRows([row(33)], { now: NOW, minRows: bad }), null,
      `minRows=${String(bad)}: one row is never a signal`,
    );
  }
  // Two rows clear the hard floor even when the configured value is nonsense.
  assert.ok(coarsenSiblingRows([row(33), row(40)], { now: NOW, minRows: Number.NaN }));
  // And a finite configured floor above the clamp is still honoured.
  assert.equal(coarsenSiblingRows([row(33), row(40)], { now: NOW, minRows: 5 }), null);
});

test("the boundary assertion catches identity keys in EVERY casing convention", () => {
  for (const p of [
    { tenantId: "x" }, { tenant_id: "x" }, { "tenant-id": "x" },
    { deskId: "y" }, { desk_id: "y" },
    { vesselName: "z" }, { vessel_name: "z" },
    { nested: { deeper: [{ deskId: "w" }] } },
  ]) {
    assert.throws(() => assertNoIdentityFields(p), /boundary violation/, JSON.stringify(p));
  }
  // legitimate keys pass
  assert.doesNotThrow(() => assertNoIdentityFields({ market_cell_id: 5, band_low: 30, n_rows: 2 }));
});
