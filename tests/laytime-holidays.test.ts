/**
 * Exact-calendar laytime v2 tests (F11): holidays deduct on SHEX-family only,
 * movable feasts are user-entered, never approximated.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { computeLaytime } from "../lib/engine/laytime";
import { basisExcludesHolidays, isHoliday } from "../lib/engine/laytime/holidays";
import type { LaytimeInput } from "../lib/engine/laytime";

const base: LaytimeInput = {
  terms: {
    form: "gencon",
    basis: "shex",
    rate_mt_day: 10000,
    turn_time_hours: 12,
    nor_tendered_at: "2026-12-24T08:00:00Z", // Thursday before Christmas
    demurrage_per_day: 10000,
    despatch_per_day: 4000,
    port_tz: "UTC", // X7.1: walls need a zone; "UTC" is the explicit legacy lane
  },
  cargo_qty_mt: 30000, // allowed 72 h
  events: [],
};

test("a fixed national holiday deducts on SHEX (and would pass unnoticed without it)", () => {
  const events = [
    { at: "2026-12-24T08:00:00Z", type: "nor_tendered" as const },
    { at: "2026-12-30T08:00:00Z", type: "completed" as const },
  ];
  const plain = computeLaytime({ ...base, events });
  // Thu 20:00 → Wed 08:00: elapsed 132 h, weekend Sat+Sun 48 h → used 84 h
  assert.equal(plain.used_hours, 84);

  const withGb = computeLaytime({ ...base, terms: { ...base.terms, port_country: "GB" }, events });
  // Christmas Day + Boxing Day (Fri/Sat already weekend here — only Fri 25th is new:
  // 2026-12-25 is a Friday → GB fixed 12-25/12-26; 12-25 Friday (new), 12-26 Saturday (already excluded)
  assert.equal(withGb.used_hours, 84 - 24, "Christmas Day (Fri) deducts 24 h on top of the weekend");
});

test("SHINC counts holidays — the basis, not the date, decides", () => {
  const r = computeLaytime({
    ...base,
    terms: { ...base.terms, basis: "shinc", port_country: "GB" },
    events: [
      { at: "2026-12-24T08:00:00Z", type: "nor_tendered" },
      { at: "2026-12-30T08:00:00Z", type: "completed" },
    ],
  });
  assert.equal(r.used_hours, 132, "SHINC includes Sundays AND holidays");
});

test("a custom holiday (the movable-feast lane) deducts exactly once", () => {
  const r = computeLaytime({
    ...base,
    terms: { ...base.terms, custom_holidays: ["2026-12-28"] },
    events: [
      { at: "2026-12-24T08:00:00Z", type: "nor_tendered" },
      { at: "2026-12-30T08:00:00Z", type: "completed" },
    ],
  });
  // 2026-12-28 is a Monday — not a weekend; custom entry deducts its 24 h
  assert.equal(r.used_hours, 84 - 24);
});

test("isHoliday: fixed per country + custom, and the basis gate", () => {
  const xmas = Date.parse("2026-12-25T00:00:00Z");
  assert.equal(isHoliday(xmas, "GB"), true);
  assert.equal(isHoliday(xmas, "gb"), true, "country codes normalize");
  assert.equal(isHoliday(xmas, "JP"), false);
  assert.equal(isHoliday(xmas, undefined, ["2026-12-25"]), true);
  assert.equal(basisExcludesHolidays("shex"), true);
  assert.equal(basisExcludesHolidays("satpm"), true);
  assert.equal(basisExcludesHolidays("shinc"), false);
  assert.equal(basisExcludesHolidays("fhinc"), false);
});
