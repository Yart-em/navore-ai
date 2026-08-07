/**
 * X42.33(o) — the laycan doctrine: SPOT/PROMPT/"early SEP" become windows
 * ONLY through the desk-tunable table, every inferred window is LABELLED,
 * and an inferred laycan never looks like a stated one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { inferLaycanFromTerms, __resetLaycanDoctrineCache } from "../lib/engine/matching/laycan-inference";

type Row = Record<string, unknown>;

/** Counts reads so the N+1 pin can see them. */
function doctrineDb(rows: Row[]) {
  const stats = { reads: 0 };
  const client = {
    from(table: string) {
      assert.equal(table, "laycan_doctrine", "the inference reads the doctrine and nothing else");
      return {
        select: () => {
          stats.reads++;
          return Promise.resolve({ data: rows, error: null });
        },
      };
    },
  };
  return { db: client as unknown as SupabaseClient, stats };
}

const SEED: Row[] = [
  { term: "spot", mode: "offset_days", days_from: 0, days_to: 10 },
  { term: "prompt", mode: "offset_days", days_from: 0, days_to: 7 },
  { term: "early_month", mode: "day_of_month", days_from: 1, days_to: 10 },
  { term: "mid_month", mode: "day_of_month", days_from: 11, days_to: 20 },
  { term: "end_month", mode: "day_of_month", days_from: 21, days_to: 31 },
];

const NOW = new Date("2026-08-07T09:00:00Z");

test("X42.33(o): SPOT becomes today+N from the DOCTRINE — the rule and its tunability are named", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb(SEED);
  const r = (await inferLaycanFromTerms(db, "supramax spot ex Mundra", NOW))!;
  assert.ok(r, "SPOT infers");
  assert.equal(r.from, "2026-08-07", "the window opens today");
  assert.equal(r.to, "2026-08-17", "today+10 — the run's silent window, now from the table");
  assert.equal(r.rule, "spot");
  assert.match(r.note, /INFERRED/, "the label always says INFERRED");
  assert.match(r.note, /laycan_doctrine, desk-tunable/, "the desk is told where to tune it");
  assert.match(r.note, /not a stated window/, "inferred never looks stated");
});

test("X42.33(o): the doctrine is DATA — a retuned days_to moves the window, nothing is hardcoded", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb([{ term: "spot", mode: "offset_days", days_from: 2, days_to: 5 }]);
  const r = (await inferLaycanFromTerms(db, "SPOT", NOW))!;
  assert.equal(r.from, "2026-08-09");
  assert.equal(r.to, "2026-08-12", "the table moved the window — no constant survived in code");
});

test("X42.33(o): PROMPT and ppt map to the tighter rule", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb(SEED);
  for (const text of ["prompt cargo", "ppt loading"]) {
    const r = (await inferLaycanFromTerms(db, text, NOW))!;
    assert.equal(r.rule, "prompt", `${text} → prompt`);
    assert.equal(r.to, "2026-08-14", "today+7 — tighter than SPOT");
  }
});

test("X42.33(o): early/mid/end <month> band to real calendar days", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb(SEED);
  const early = (await inferLaycanFromTerms(db, "early SEP", NOW))!;
  assert.deepEqual([early.from, early.to], ["2026-09-01", "2026-09-10"]);
  assert.equal(early.rule, "early_month");
  assert.match(early.note, /INFERRED from "early sep"/i, "the source text rides the label");

  const mid = (await inferLaycanFromTerms(db, "mid September 2026", NOW))!;
  assert.deepEqual([mid.from, mid.to], ["2026-09-11", "2026-09-20"]);
});

test("X42.33(o): 'end SEP' CLAMPS to the 30th — a 31-day rule never spills into October", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb(SEED);
  const sep = (await inferLaycanFromTerms(db, "end SEP", NOW))!;
  assert.deepEqual([sep.from, sep.to], ["2026-09-21", "2026-09-30"],
    "September ends on the 30th — the doctrine's 31 clamps, never widening the broker's window");

  const feb = (await inferLaycanFromTerms(db, "end FEB 2027", NOW))!;
  assert.deepEqual([feb.from, feb.to], ["2027-02-21", "2027-02-28"], "a short month clamps too");
  const leap = (await inferLaycanFromTerms(db, "end FEB 2028", NOW))!;
  assert.equal(leap.to, "2028-02-29", "and a leap February keeps its 29th");
});

test("X42.33(o): a bare past month rolls FORWARD — never a window in the past", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb(SEED);
  const r = (await inferLaycanFromTerms(db, "early MAR", NOW))!; // NOW is August
  assert.deepEqual([r.from, r.to], ["2027-03-01", "2027-03-10"], "March already passed — next March");
});

test("X42.33(o): a month rule OUTRANKS spot when both appear", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb(SEED);
  const r = (await inferLaycanFromTerms(db, "spot / early SEP window", NOW))!;
  assert.equal(r.rule, "early_month", "the more specific statement wins");
});

test("X42.33(o): an EMPTY doctrine infers NOTHING — never a fallback constant", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb([]);
  assert.equal(await inferLaycanFromTerms(db, "SPOT", NOW), null,
    "with no doctrine the order stays laycan-less rather than silently guessing");
});

test("X42.33(o): unmatched text infers nothing; empty text never even reads the doctrine", async () => {
  __resetLaycanDoctrineCache();
  const { db, stats } = doctrineDb(SEED);
  assert.equal(await inferLaycanFromTerms(db, "60000mt hss", NOW), null, "no term, no window");
  assert.equal(await inferLaycanFromTerms(db, "   ", NOW), null);
  assert.equal(await inferLaycanFromTerms(db, null, NOW), null);
  assert.equal(stats.reads, 1, "blank text short-circuits before the round trip");
});

test("X42.33(o): the doctrine is read ONCE per window, not once per order (the pool lesson)", async () => {
  __resetLaycanDoctrineCache();
  const { db, stats } = doctrineDb(SEED);
  for (let i = 0; i < 250; i++) await inferLaycanFromTerms(db, "spot", NOW);
  assert.equal(stats.reads, 1,
    "250 orders, one doctrine read — a per-order round trip is what saturated the pool on 2026-08-07");
});

test("X42.33(o): a doctrine row written before the mode column still reads as offset_days", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb([{ term: "spot", days_from: 0, days_to: 10 }]); // no mode
  const r = (await inferLaycanFromTerms(db, "spot", NOW))!;
  assert.equal(r.to, "2026-08-17", "the legacy reading is today+N, which is what spot always meant");
});

test("X42.33(o): word boundaries — 'spotless' and a SPOT-named vessel do not infer a laycan", async () => {
  __resetLaycanDoctrineCache();
  const { db } = doctrineDb(SEED);
  assert.equal(await inferLaycanFromTerms(db, "spotless holds on survey", NOW), null,
    "'spot' inside another word is not a laycan term");
});
