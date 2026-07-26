/**
 * Cross-tenant identity (X1.3): five desks hearing one fixture → one row,
 * n=5. Under-merging is safe; over-merging corrupts. Plus the rate-claim
 * fold: disputed rates both kept, basis-unknown never aggregates (§2.6a on
 * the shared plane too).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  vesselKey,
  fixtureKey,
  tonnageKey,
  cargoKey,
  negoKey,
  reduceRateClaims,
  RATE_DISPUTE_TOLERANCE,
  type RateClaim,
} from "../lib/market/identity";

test("vessel identity: imo wins; name alone is never enough (fix #15 cross-tenant)", () => {
  assert.equal(vesselKey({ imo: 9123456, name: "MV Foo" }), "imo:9123456");
  assert.equal(vesselKey({ imo: null, name: "MV Foo", dwt: 56732 }), "name:mv foo:d55");
  assert.equal(
    vesselKey({ imo: null, name: "MV Foo", dwt: null }),
    null,
    "no IMO and no DWT band → NO identity: two vessels sharing a name must never collapse into one market row",
  );
  assert.equal(vesselKey({ imo: null, name: null, dwt: 56732 }), null, "no imo, no name → no identity");
});

test("two same-name/IMO-less/DWT-less vessels do NOT share a fixture key (over-merge corrupts)", () => {
  const a = fixtureKey({ vessel: { imo: null, name: "MV Pacific Glory", dwt: null }, load: "BRSSZ", disch: "CNSHA", laycan_from: "2026-08-01" });
  const b = fixtureKey({ vessel: { imo: null, name: "MV Pacific Glory", dwt: null }, load: "BRSSZ", disch: "CNSHA", laycan_from: "2026-08-01" });
  assert.equal(a, null);
  assert.equal(b, null);
});

test("five tenants, one fixture: identical keys (the X1.3 acceptance case)", () => {
  const heard = { imo: 9123456, name: "MV Shared", dwt: 56732 };
  const keys = new Set(
    Array.from({ length: 5 }, () =>
      fixtureKey({ vessel: heard, load: "BRSSZ", disch: "CNSHA", laycan_from: "2026-08-01" }),
    ),
  );
  assert.equal(keys.size, 1);
});

test("a different laycan or route is a different fixture (under-merge is safe)", () => {
  const v = { imo: 9123456 };
  const a = fixtureKey({ vessel: v, load: "BRSSZ", disch: "CNSHA", laycan_from: "2026-08-01" });
  const b = fixtureKey({ vessel: v, load: "BRSSZ", disch: "CNSHA", laycan_from: "2026-08-15" });
  const c = fixtureKey({ vessel: v, load: "BRSSZ", disch: "SGSIN", laycan_from: "2026-08-01" });
  assert.notEqual(a, b);
  assert.notEqual(a, c);
});

test("missing identity parts return null — never a half-key that could collide", () => {
  assert.equal(fixtureKey({ vessel: { imo: null, name: null }, load: "BRSSZ", disch: "CNSHA" }), null);
  assert.equal(fixtureKey({ vessel: { imo: 1 }, load: null, disch: "CNSHA" }), null);
  assert.equal(tonnageKey({ vessel: { imo: 1 }, open_port: null }), null);
  assert.equal(cargoKey({ commodity: null, qty_mt: 50000, load: "BRSSZ", disch: "CNSHA" }), null);
  assert.equal(negoKey({ load: "BRSSZ", disch: "CNSHA", size_class: null }), null);
});

test("tonnage / cargo / nego keys carry their defining dimensions", () => {
  assert.equal(
    tonnageKey({ vessel: { imo: 9 }, open_port: "nlrtm ", open_date: "2026-07-28" }),
    "tn|imo:9|NLRTM|2026-07-28",
  );
  assert.equal(
    cargoKey({ commodity: "Iron Ore", qty_mt: 56732, load: "BRSSZ", disch: "CNSHA", laycan_from: "2026-08-01" }),
    "cg|iron ore|q55|BRSSZ→CNSHA|2026-08-01",
  );
  assert.equal(
    negoKey({ load: "BRSSZ", disch: "CNSHA", size_class: "Supramax", laycan_from: "2026-08-01" }),
    "ng|BRSSZ→CNSHA|supramax|2026-08",
  );
});

test("rate fold: two agreeing claims corroborate, highest confidence headlines", () => {
  const claims: RateClaim[] = [
    { rate: 31.5, basis: "fio", confidence: 0.7, heard_at: "2026-07-26T08:00:00Z" },
    { rate: 31.6, basis: "fio", confidence: 0.9, heard_at: "2026-07-26T09:00:00Z" },
  ];
  const r = reduceRateClaims(claims);
  assert.equal(r.headline_rate, 31.6);
  assert.equal(r.headline_basis, "fio");
  assert.equal(r.disputed, false);
  assert.equal(r.aggregable, true);
});

test("rate fold: same-basis claims beyond tolerance are disputed, both kept", () => {
  assert.ok(RATE_DISPUTE_TOLERANCE <= 0.05, "tolerance must be tight enough to mean 'same print'");
  const r = reduceRateClaims([
    { rate: 31.5, basis: "fio", confidence: 0.9, heard_at: "2026-07-26T08:00:00Z" },
    { rate: 33.0, basis: "fio", confidence: 0.6, heard_at: "2026-07-26T09:00:00Z" },
  ]);
  assert.equal(r.disputed, true);
  assert.equal(r.headline_rate, 31.5, "higher-confidence claim headlines");
});

test("rate fold: a dispute in a NON-headline basis still flags the row; bases compare case-normalized", () => {
  // headline is fiost @0.95; two fio claims 27% apart — a dispute the headline's
  // own basis is not part of. The row must still read disputed.
  const r = reduceRateClaims([
    { rate: 35.0, basis: "fiost", confidence: 0.95, heard_at: "2026-07-26T08:00:00Z" },
    { rate: 31.5, basis: "fio", confidence: 0.9, heard_at: "2026-07-26T09:00:00Z" },
    { rate: 40.0, basis: "fio", confidence: 0.8, heard_at: "2026-07-26T10:00:00Z" },
  ]);
  assert.equal(r.headline_basis, "fiost");
  assert.equal(r.disputed, true, "the fio pair disagrees — the flag is a property of the pair, not the headline");

  const cased = reduceRateClaims([
    { rate: 31.5, basis: "FIO", confidence: 0.9, heard_at: "2026-07-26T08:00:00Z" },
    { rate: 40.0, basis: "fio", confidence: 0.8, heard_at: "2026-07-26T09:00:00Z" },
  ]);
  assert.equal(cased.disputed, true, "FIO ≡ fio — case is not a different basis");
});

test("rate fold: different bases are not a dispute; basis-unknown never aggregates", () => {
  const r = reduceRateClaims([
    { rate: 31.5, basis: "fio", confidence: 0.9, heard_at: "2026-07-26T08:00:00Z" },
    { rate: 33.0, basis: "fiost", confidence: 0.6, heard_at: "2026-07-26T09:00:00Z" },
  ]);
  assert.equal(r.disputed, false, "fio vs fiost is apples-oranges, not a disagreement");

  const noBasis = reduceRateClaims([{ rate: 31.5, basis: null, confidence: 0.9, heard_at: "2026-07-26T08:00:00Z" }]);
  assert.equal(noBasis.aggregable, false, "§2.6a: basis-unknown rates never aggregate");
  assert.equal(noBasis.headline_rate, null, "stored and shown, but not headlined as a level");
});
