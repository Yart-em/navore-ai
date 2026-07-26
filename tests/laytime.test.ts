/**
 * Laytime engine golden cases — every expectation hand-computed (SOW F11/F6).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { computeLaytime, LaytimeError } from "../lib/engine/laytime";
import type { LaytimeInput } from "../lib/engine/laytime";

const base: LaytimeInput = {
  terms: {
    form: "gencon",
    basis: "shinc",
    rate_mt_day: 10000,
    turn_time_hours: 12,
    nor_tendered_at: "2026-07-20T08:00:00Z", // Monday
    demurrage_per_day: 10000,
    despatch_per_day: 4000,
  },
  cargo_qty_mt: 30000, // allowed 72 h
  events: [],
};

test("SHINC simple: work inside the allowed time earns despatch", () => {
  const r = computeLaytime({
    ...base,
    events: [
      { at: "2026-07-20T08:00:00Z", type: "nor_tendered" },
      { at: "2026-07-20T14:00:00Z", type: "berthed" },
      { at: "2026-07-23T08:00:00Z", type: "completed" },
    ],
  });
  // start Mon 20:00 (NOR + 12h), complete Thu 08:00 → elapsed 60 h, used 60 h
  assert.equal(r.allowed_hours, 72);
  assert.equal(r.used_hours, 60);
  assert.equal(r.balance_hours, 12);
  assert.equal(r.demurrage_hours, 0);
  assert.equal(r.despatch_hours, 12);
  assert.equal(r.despatch_usd, 2000); // 12 h × $4,000/day
});

test("SHEX excludes the weekend from used time", () => {
  const r = computeLaytime({
    ...base,
    terms: { ...base.terms, basis: "shex", port_tz: "UTC" },
    events: [
      { at: "2026-07-23T08:00:00Z", type: "nor_tendered" }, // Thursday
      { at: "2026-07-30T08:00:00Z", type: "completed" }, // next Thursday
    ],
  });
  // start Thu 20:00, elapsed 156 h, excluded Sat+Sun 48 h → used 108 h
  assert.equal(r.used_hours, 108);
  assert.equal(r.demurrage_hours, 36);
  assert.equal(r.demurrage_usd, 15000); // 36 h × $10,000/day
});

test("SATPM excludes from Saturday noon to Monday midnight", () => {
  const r = computeLaytime({
    ...base,
    terms: { ...base.terms, basis: "satpm", port_tz: "UTC" },
    events: [
      { at: "2026-07-24T08:00:00Z", type: "nor_tendered" }, // Friday
      { at: "2026-07-27T08:00:00Z", type: "completed" }, // Monday
    ],
  });
  // start Fri 20:00, elapsed 60 h, excluded Sat 12:00→Mon 00:00 = 36 h → used 24 h
  assert.equal(r.used_hours, 24);
  assert.equal(r.demurrage_hours, 0);
  assert.equal(r.balance_hours, 48);
});

test("WWD deducts weather interruptions only when the terms say so", () => {
  const events = [
    { at: "2026-07-20T08:00:00Z", type: "nor_tendered" as const },
    { at: "2026-07-21T12:00:00Z", type: "interruption_start" as const, note: "rain stopped loading" },
    { at: "2026-07-22T12:00:00Z", type: "interruption_end" as const },
    { at: "2026-07-25T08:00:00Z", type: "completed" as const },
  ];
  const wwd = computeLaytime({ ...base, terms: { ...base.terms, wwd: true }, events });
  // elapsed Mon 20:00→Sat 08:00 = 108 h, rain 24 h deducted → used 84 h → demurrage 12 h
  assert.equal(wwd.used_hours, 84);
  assert.equal(wwd.interruption_hours, 24);
  assert.equal(wwd.demurrage_hours, 12);

  const notWwd = computeLaytime({ ...base, terms: { ...base.terms, wwd: false }, events });
  assert.equal(notWwd.used_hours, 108);
  assert.equal(notWwd.demurrage_hours, 36);
});

test("once-on-demurrage: no further weekend deductions after the allowed time is out", () => {
  const r = computeLaytime({
    ...base,
    terms: { ...base.terms, basis: "shex", once_on_demurrage: true, port_tz: "UTC" },
    events: [
      { at: "2026-07-20T08:00:00Z", type: "nor_tendered" }, // Monday
      { at: "2026-07-27T20:00:00Z", type: "completed" }, // next Monday evening
    ],
  });
  // start Mon 20:00; allowed 72 h counting time is out Thu 20:00 — before the
  // weekend; from then EVERY hour counts: demurrage = Thu 20:00 → Mon 20:00 = 96 h
  assert.equal(r.used_hours, 120); // 168 elapsed − 48 weekend (for the balance)
  assert.equal(r.demurrage_hours, 96);
  assert.equal(r.demurrage_usd, 40000);
});

test("NOR valid-from clamps the start; earlier commencement pulls it forward", () => {
  const r = computeLaytime({
    ...base,
    terms: { ...base.terms, nor_valid_from: "2026-07-22T08:00:00Z" },
    events: [
      { at: "2026-07-20T08:00:00Z", type: "nor_tendered" },
      { at: "2026-07-21T12:00:00Z", type: "commenced" }, // before NOR + turn
      { at: "2026-07-22T20:00:00Z", type: "completed" },
    ],
  });
  // clamped start would be Wed 20:00, but work started Tue 12:00 → start there
  assert.equal(r.laytime_from, "2026-07-21T12:00:00.000Z");
  assert.equal(r.used_hours, 32);
  assert.ok(r.audit.some((l) => l.includes("before NOR")));
});

test("unsupported or contradictory input throws — the human lane, never a guess", () => {
  assert.throws(() => computeLaytime({ ...base, terms: { ...base.terms, rate_mt_day: 0 } }), LaytimeError);
  assert.throws(
    () =>
      computeLaytime({
        ...base,
        events: [
          { at: "2026-07-20T08:00:00Z", type: "nor_tendered" },
          { at: "2026-07-21T12:00:00Z", type: "interruption_start" },
          { at: "2026-07-23T08:00:00Z", type: "completed" },
        ],
      }),
    LaytimeError, // unclosed interruption
  );
  assert.throws(
    () => computeLaytime({ ...base, terms: { ...base.terms, nor_tendered_at: "not a date" } }),
    LaytimeError,
  );
  assert.throws(
    () =>
      computeLaytime({
        ...base,
        events: [
          { at: "2026-07-20T08:00:00Z", type: "nor_tendered" },
          { at: "2026-07-19T08:00:00Z", type: "completed" }, // completion before start
        ],
      }),
    LaytimeError,
  );
});

test("the audit trail carries every line of the calculation", () => {
  const r = computeLaytime({
    ...base,
    events: [
      { at: "2026-07-20T08:00:00Z", type: "nor_tendered" },
      { at: "2026-07-23T08:00:00Z", type: "completed" },
    ],
  });
  const joined = r.audit.join("\n");
  assert.match(joined, /allowed 72\.00 h/);
  assert.match(joined, /used 60\.00 h/);
  assert.match(joined, /laytime starts/);
  assert.match(joined, /despatch/);
});

test("determinism: same SoF, byte-identical result", () => {
  const input: LaytimeInput = {
    ...base,
    events: [
      { at: "2026-07-20T08:00:00Z", type: "nor_tendered" },
      { at: "2026-07-25T08:00:00Z", type: "completed" },
    ],
  };
  assert.equal(JSON.stringify(computeLaytime(input)), JSON.stringify(computeLaytime(input)));
});
