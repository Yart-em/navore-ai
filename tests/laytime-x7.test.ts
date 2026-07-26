/**
 * Laytime v2 (Market-Execution-SOW X7): port-local calendars (the Singapore
 * SHEX golden at UTC+8, hand-computed), the UU/EIU triplet, zone rejection,
 * SATPM's local noon, and the reversible two-port pooled account.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { computeLaytime, computeReversibleLaytime, LaytimeError } from "../lib/engine/laytime";

/* ─── X7.1: the Singapore SHEX golden (weekend boundary at UTC+8) ─── */

test("X7.1 pin: Singapore SHEX — the weekend wall sits at UTC+8, hand-computed", () => {
  // NOR Fri 2026-07-24T08:00Z + 12h turn → start Fri 20:00Z = SATURDAY 04:00 SGT.
  // Completed Mon 2026-07-27T08:00Z = Mon 16:00 SGT. Elapsed 60h.
  // UTC+8 local segments: Sat 04:00→24:00 SGT (excluded 20h), Sun (excluded 24h),
  // Mon 00:00→16:00 SGT (count 16h) → excluded 44h, used 16h.
  // The UTC walk says Friday (count) and returns used 12h — the audited ±8–12h error.
  const r = computeLaytime({
    terms: {
      form: "gencon", basis: "shex", rate_mt_day: 10000, turn_time_hours: 12,
      nor_tendered_at: "2026-07-24T08:00:00Z", demurrage_per_day: 10000, despatch_per_day: 4000,
      port_tz: "Asia/Singapore",
    },
    cargo_qty_mt: 10000, // allowed 24h
    events: [
      { at: "2026-07-24T08:00:00Z", type: "nor_tendered" },
      { at: "2026-07-27T08:00:00Z", type: "completed" },
    ],
  });
  assert.equal(r.excluded_hours, 44);
  assert.equal(r.used_hours, 16);
  assert.equal(r.demurrage_hours, 0);
  assert.equal(r.despatch_hours, 8);
  assert.equal(r.despatch_usd, 1333.33);

  // the same window in the legacy UTC lane: 12h used — the difference IS the fix
  const utc = computeLaytime({
    terms: {
      form: "gencon", basis: "shex", rate_mt_day: 10000, turn_time_hours: 12,
      nor_tendered_at: "2026-07-24T08:00:00Z", port_tz: "UTC",
    },
    cargo_qty_mt: 10000,
    events: [
      { at: "2026-07-24T08:00:00Z", type: "nor_tendered" },
      { at: "2026-07-27T08:00:00Z", type: "completed" },
    ],
  });
  assert.equal(utc.used_hours, 12);
  assert.notEqual(r.used_hours, utc.used_hours, "the boundary moves real hours — that is the point of X7.1");
});

test("X7.1: wall bases REJECT a missing zone — never a guessed calendar (and shinc needs none)", () => {
  assert.throws(
    () => computeLaytime({
      terms: { form: "gencon", basis: "shex", rate_mt_day: 10000, turn_time_hours: 12, nor_tendered_at: "2026-07-24T08:00:00Z" },
      cargo_qty_mt: 10000,
      events: [
        { at: "2026-07-24T08:00:00Z", type: "nor_tendered" },
        { at: "2026-07-27T08:00:00Z", type: "completed" },
      ],
    }),
    LaytimeError,
  );
  assert.throws(
    () => computeLaytime({
      terms: { form: "gencon", basis: "shex", rate_mt_day: 10000, turn_time_hours: 12, nor_tendered_at: "2026-07-24T08:00:00Z", port_tz: "Mars/Olympus" },
      cargo_qty_mt: 10000,
      events: [
        { at: "2026-07-24T08:00:00Z", type: "nor_tendered" },
        { at: "2026-07-27T08:00:00Z", type: "completed" },
      ],
    }),
    /unknown IANA timezone/,
  );
  // shinc has no walls: no tz required, no error
  const shinc = computeLaytime({
    terms: { form: "gencon", basis: "shinc", rate_mt_day: 10000, turn_time_hours: 12, nor_tendered_at: "2026-07-24T08:00:00Z" },
    cargo_qty_mt: 10000,
    events: [
      { at: "2026-07-24T08:00:00Z", type: "nor_tendered" },
      { at: "2026-07-27T08:00:00Z", type: "completed" },
    ],
  });
  assert.ok(shinc.used_hours > 0);
});

/* ─── X7.2: the UU/EIU axis ─── */

const UU_WINDOW = {
  cargo_qty_mt: 30000, // allowed 72h
  events: [
    { at: "2026-07-23T08:00:00Z", type: "nor_tendered" as const }, // Thursday
    { at: "2026-07-30T08:00:00Z", type: "completed" as const }, // next Thursday
  ],
};
const UU_TERMS = { form: "gencon" as const, rate_mt_day: 10000, turn_time_hours: 12, nor_tendered_at: "2026-07-23T08:00:00Z", demurrage_per_day: 10000, port_tz: "UTC" };

test("X7.2 triplet: UU-with-work counts the worked weekend day; EIU excludes regardless", () => {
  // start Thu 20:00, elapsed 156h, weekend Sat+Sun inside.
  const withWork = computeLaytime({
    terms: { ...UU_TERMS, basis: "shex_uu" },
    ...UU_WINDOW,
    events: [
      ...UU_WINDOW.events,
      { at: "2026-07-25T12:00:00Z", type: "hoses_connected" as const }, // Saturday work evidence
    ],
  });
  // Saturday COUNTS under UU (work shown), Sunday still excluded → used 156 − 24 = 132
  assert.equal(withWork.used_hours, 132);
  assert.equal(withWork.demurrage_hours, 60);

  const eiu = computeLaytime({
    terms: { ...UU_TERMS, basis: "shex_eiu" },
    ...UU_WINDOW,
    events: [
      ...UU_WINDOW.events,
      { at: "2026-07-25T12:00:00Z", type: "hoses_connected" as const },
    ],
  });
  // EIU excludes the weekend EVEN THOUGH work happened → used 108
  assert.equal(eiu.used_hours, 108);
  assert.equal(eiu.demurrage_hours, 36);
});

test("X7.2: shex_uu with NO work evidence throws the unsupported-clause error (silence was the bug)", () => {
  assert.throws(
    () => computeLaytime({ terms: { ...UU_TERMS, basis: "shex_uu" }, ...UU_WINDOW }),
    /shex_uu requires work evidence/,
  );
});

/* ─── X7.1: SATPM's noon wall is local too ─── */

test("X7.1: SATPM at UTC+8 — local noon, hand-computed divergence from UTC", () => {
  // NOR Sat 2026-07-25T00:00Z + 12h → start Sat 12:00Z = Sat 20:00 SGT (already
  // inside the span locally). Completed Mon 2026-07-27T08:00Z. Elapsed 44h.
  // +8: excluded Sat 12:00Z→Sat 16:00Z (4h — local noon already passed at start)
  //     + Sun 24h = 28h → used 16h.
  // UTC: excluded Sat 12:00Z→Mon 00:00Z = 36h → used 8h. The 8h delta IS the error.
  const mk = (tz: string) => computeLaytime({
    terms: { form: "gencon", basis: "satpm", rate_mt_day: 1000, turn_time_hours: 12, nor_tendered_at: "2026-07-25T00:00:00Z", port_tz: tz },
    cargo_qty_mt: 30000, // allowed 720h — no demurrage noise
    events: [
      { at: "2026-07-25T00:00:00Z", type: "nor_tendered" },
      { at: "2026-07-27T08:00:00Z", type: "completed" },
    ],
  });
  assert.equal(mk("Asia/Singapore").used_hours, 16);
  assert.equal(mk("UTC").used_hours, 8);
});

/* ─── X7.3: the reversible pooled account ─── */

test("X7.3: reversible pools allowed and used; demurrage prorates by where used hours landed", () => {
  // load: shinc, turn 0, NOR Mon 00:00, completed Wed 18:00 → used 66h, allowed 24h
  // disch: NOR Thu 00:00, completed Thu 12:00 → used 12h, allowed 24h
  // pooled: allowed 48, used 78, balance −30 → demurrage 30h (not 42 + 12 despatch)
  const load = {
    terms: { form: "gencon" as const, basis: "shinc" as const, rate_mt_day: 10000, turn_time_hours: 0, nor_tendered_at: "2026-07-20T00:00:00Z", demurrage_per_day: 10000 },
    cargo_qty_mt: 10000,
    events: [
      { at: "2026-07-20T00:00:00Z", type: "nor_tendered" as const },
      { at: "2026-07-22T18:00:00Z", type: "completed" as const },
    ],
  };
  const disch = {
    terms: { form: "gencon" as const, basis: "shinc" as const, rate_mt_day: 10000, turn_time_hours: 0, nor_tendered_at: "2026-07-23T00:00:00Z", demurrage_per_day: 5000 },
    cargo_qty_mt: 10000,
    events: [
      { at: "2026-07-23T00:00:00Z", type: "nor_tendered" as const },
      { at: "2026-07-23T12:00:00Z", type: "completed" as const },
    ],
  };
  const r = computeReversibleLaytime(load, disch);
  assert.equal(r.allowed_hours, 48);
  assert.equal(r.used_hours, 78);
  assert.equal(r.demurrage_hours, 30);
  // usd = 30/24 × (10000 × 66/78 + 5000 × 12/78) = 1.25 × 9230.769… = 11538.46
  assert.equal(r.demurrage_usd, 11538.46);
  assert.ok(r.audit[0].includes("REVERSIBLE"));
  assert.ok(r.audit.some((l) => l.startsWith("load:") && l.startsWith("disch:") === false));
});
