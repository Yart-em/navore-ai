/**
 * X44.4 — the idle ballast hull's open POSITION and open DATE.
 * X44.6 — statics pacing: a budgeted, priority-ordered stage that names what
 *          it never asked, instead of an unbounded one that kills the run.
 *
 * Both defects came out of the live Orlivka QA, and both were invisible to a
 * green suite because both are about scale and about absent fields.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureStatics, emptyStaticsStats } from "../lib/ais/statics";
import { plausibleDraftCeilingM } from "../lib/engine/matching/cargo-spec";

const laneSrc = readFileSync(new URL("../lib/engine/matching/x40-lane.ts", import.meta.url), "utf8");
const funnelSrc = readFileSync(new URL("../lib/engine/matching/funnel.ts", import.meta.url), "utf8");
const runSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");

/* ───────────────────────────── X44.4 ───────────────────────────── */

test("X44.4: coordinates ARE an open position — the funnel no longer demands a port CODE", () => {
  // ASTROL 2 / VOLGA / RIMONA: in band, in circle, shallow enough, and dropped
  // for want of a name for the anchorage they were sitting in.
  assert.ok(/:\s*c\.open_coords\s*\n?\s*\?\s*\[\{\s*\.\.\.c\.open_coords\s*\}\]/.test(funnelSrc),
    "a candidate with coords but no open_port still yields a position ref");
  assert.ok(funnelSrc.includes("X44.4: coordinates ARE an open position"), "the reason is on the code");
});

test("X44.4: an idle ballast hull takes her CURRENT FIX as the open position", () => {
  assert.ok(laneSrc.includes("open position taken at her CURRENT FIX"), "the row says where the leg is measured from");
  assert.ok(/openPort == null && openCoords == null && pos\?\.lat != null && pos\?\.lon != null/.test(laneSrc),
    "it fires only when she genuinely has no open port and genuinely has a fix");
});

test("X44.4: the inferred open date is NAMED as an inference and rides the row", () => {
  assert.ok(laneSrc.includes("open date INFERRED from idle state — not declared"), "the desk sees it is an inference");
  assert.ok(laneSrc.includes("free_at_inferred: e?.openDateInferred ?? false"), "and it is structured, not only prose");
  assert.ok(/idleAtRest = \(pos\?\.status === "anchored" \|\| pos\?\.status === "moored"\)/.test(laneSrc),
    "idle is read from the speed-derived status, not guessed");
});

test("X44.4: the inference does NOT invent a second default for the same unknown", () => {
  // The funnel already reads a missing open date as "open now". A different
  // default here shifted timing for hulls the funnel already dated and flipped
  // their bridge_or_gone verdict — the X40.9.9 doctrine test caught it.
  assert.ok(!/idle_open_buffer_d/.test(laneSrc), "no competing buffer constant is applied");
  assert.ok(laneSrc.includes("read as open NOW"), "the inference agrees with the funnel's standing assumption");
});

/* ───────────────────────────── X44.6 ───────────────────────────── */

test("X44.6: the statics stage is BUDGETED — unasked hulls are deferred, never stamped", async () => {
  const calls: number[] = [];
  const db = staticsDbStub();
  const stats = await ensureStatics(db, [101, 102, 103, 104], {
    persist: false,
    budgetMs: 0, // already expired: nothing may be asked
    fetchOne: async (imo) => { calls.push(imo); return null; },
  });
  assert.equal(calls.length, 0, "an exhausted budget starts no vendor calls");
  assert.equal(stats.deferred, 4, "every unasked hull is counted");
  assert.equal(stats.vendor_miss, 0, "deferred is NOT a miss — she was never asked");
  assert.ok(stats.errors.some((e) => e.includes("re-queue on the next slice")),
    "the shortfall is loud, so a partial board is never read as a complete one");
});

test("X44.6: a deferred hull is never marked checked — the marker means the vendor ANSWERED", async () => {
  // 0094's statics_checked_at is what stops a hull being re-pounded. Stamping
  // a hull we never asked would cost her every future run.
  const updates: unknown[] = [];
  const db = staticsDbStub({ onUpdate: (patch) => updates.push(patch) });
  await ensureStatics(db, [101], { persist: true, budgetMs: 0, fetchOne: async () => null });
  assert.equal(updates.length, 0, "no miss-stamp for a hull that was never asked");
  assert.ok(/!deferredSet\.has\(imo\)/.test(readFileSync(new URL("../lib/ais/statics.ts", import.meta.url), "utf8")),
    "the miss-stamp explicitly excludes the deferred set");
});

test("X44.6: a budget that has room still spends normally", async () => {
  const calls: number[] = [];
  const db = staticsDbStub();
  const stats = await ensureStatics(db, [101, 102], {
    persist: false,
    budgetMs: 60_000,
    fetchOne: async (imo) => { calls.push(imo); return { name: `S${imo}`, dwt: 7000, builtYear: 2010, draughtMaxM: 7.2 } as never; },
  });
  assert.equal(calls.length, 2, "both hulls asked");
  assert.equal(stats.deferred, 0);
  assert.equal(stats.fetched, 2);
});

test("X44.6: the lane orders the spend nearest-and-plausible first, and bounds it", () => {
  assert.ok(runSrc.includes("budgetMs: STATICS_BUDGET_MS"), "the stage is bounded at the call site");
  assert.ok(/const STATICS_BUDGET_MS = [\d_]+;/.test(runSrc), "the budget is a named constant");
  assert.ok(runSrc.includes("plausibleDraftCeilingM(band.max_dwt)"), "the band's ceiling sets the plausibility test");
  assert.ok(/\.sort\(\(a, b\) => \(a\.tooDeep === b\.tooDeep \? a\.nm - b\.nm : a\.tooDeep \? 1 : -1\)\)/.test(runSrc),
    "implausible hulls sort LAST; within a group, nearest first");
  assert.ok(runSrc.includes("DEFERRED (budget"), "the run reports what it could not reach");
});

test("X44.6: the plausibility ceiling separates a coaster from a capesize", () => {
  const coasterCeiling = plausibleDraftCeilingM(7_438); // the Orlivka band's cap
  assert.ok(coasterCeiling > 7 && coasterCeiling < 12,
    `a ~7,400 dwt ceiling should sit in single digits, got ${coasterCeiling.toFixed(2)}`);
  assert.ok(18 > coasterCeiling, "a capesize drawing 18 m is ruled out of a coaster band's priority");
  // and it never excludes on its own — VOLGA (8,010 dwt on 5.5 m) sorts FIRST,
  // not last, because shallow-draft river-sea designs are real
  assert.ok(5.5 < coasterCeiling, "a genuine shallow river-sea hull stays in the plausible group");
});

test("X44.6: emptyStaticsStats carries the deferred counter", () => {
  assert.equal(emptyStaticsStats().deferred, 0);
});

/** A minimal PostgREST-shaped stub: the registry knows nothing, so every hull needs a call. */
function staticsDbStub(opts: { onUpdate?: (patch: unknown) => void } = {}) {
  return {
    from() {
      const chain: Record<string, unknown> = {};
      const self = () => chain as never;
      chain.select = () => self();
      chain.in = async () => ({ data: [], error: null });
      chain.update = (patch: unknown) => { opts.onUpdate?.(patch); return self(); };
      chain.insert = async () => ({ error: null });
      chain.eq = () => self();
      chain.is = async () => ({ error: null });
      return chain as never;
    },
  } as never;
}

/* ─────────────── the laden leg: routed ONCE, by the caller ─────────────── */

test("the laden leg is routed ONCE — the lane takes the caller's coordinate-snapped value", () => {
  // The defect that made all three live desk boards empty. lane-run resolved
  // UAORL→SYLTK to 1,116 nm via coordinate-snap; x40-lane re-derived the same
  // leg from bare codes, threw ("unknown port code UAORL"), and every
  // candidate became "fixability UNPRICED — the laden leg is absent" while the
  // correct answer sat a few hundred lines away in the same run.
  assert.ok(/let ladenNm: number \| null = order\.laden_nm \?\? null;/.test(laneSrc),
    "the caller's routed leg is the primary source");
  assert.ok(/if \(ladenNm == null && order\.disch_port\)/.test(laneSrc),
    "the bare-code route survives only as a fallback");
  assert.ok(laneSrc.includes("laden_nm?: number | null;"), "LaneOrder carries it");
  assert.ok(runSrc.includes("order.laden_nm = ladenNm;"), "lane-run hands over the leg it already routed");
});

test("the gazetteer-only ports of the three live orders are exactly the ones bare codes cannot route", async () => {
  const { routeBetween } = await import("../lib/engine/routing");
  for (const [a, b] of [["UAORL", "SYLTK"], ["RUNVS", "TNBIZ"], ["ARROS", "VEPBL"]]) {
    assert.throws(() => routeBetween(a as never, b as never), /unknown port code/,
      `${a}→${b} must still fail on bare codes — this is why the caller routes it`);
  }
  // and the same leg, coordinate-snapped, is a real distance
  const snapped = routeBetween(
    { lat: 45.30, lon: 28.48, code: "UAORL" } as never,
    { lat: 35.5167, lon: 35.7833, code: "SYLTK" } as never,
  );
  assert.ok(snapped.distance_nm > 900 && snapped.distance_nm < 1400,
    `Orlivka→Latakia should be ~1,116 nm, got ${Math.round(snapped.distance_nm)}`);
});

/* ───────── the dest-capture cross-index: resolve once, not per row ───────── */

test("dest-capture resolves each DISTINCT destination once, concurrently", () => {
  // 175 s of a 300 s invocation, measured live: `await resolvePlace(...)` ran
  // once per position row, in sequence, over up to 2,000 rows — and often a
  // second round-trip for coordinates after it. Destination texts are port
  // names and repeat hard across hulls, so the distinct set is a fraction of
  // the rows. This is the single reason the lane could not finish.
  assert.ok(/const distinctDests = \[\.\.\.new Set\(rows\.map\(/.test(runSrc),
    "the distinct destination set is computed before any resolving");
  assert.ok(/await pool\(distinctDests, \d+, async \(text\) => \{/.test(runSrc),
    "distinct destinations resolve CONCURRENTLY through the shared pool");
  assert.ok(!/for \(const p of posRows \?\? \[\]\) \{[\s\S]{0,400}await resolvePlace\(/.test(runSrc),
    "no per-row await of resolvePlace survives");
  assert.ok(runSrc.includes("destGeoByText.get(String(p.destination_text))"),
    "the row walk reads the memo instead of hitting the database again");
  assert.ok(runSrc.includes("distinct destination(s) — resolved once each"),
    "the run reports the row-to-distinct ratio, so a regression is visible in the log");
});

test("dest-capture: one unresolvable destination cannot take the cross-index down", () => {
  assert.ok(/catch \{\s*\n\s*destGeoByText\.set\(text, null\);/.test(runSrc),
    "a throwing resolve records a null and the walk continues");
});

/* ───── the statics call site must not re-narrow the widened trigger ───── */

test("the lane asks for ANY missing static, not just a missing dwt", () => {
  // X42.34(S2) widened ensureStatics' trigger from dwt-null to any-missing —
  // and the call site then filtered on `r.dwt == null` before calling it, so
  // the widening never reached production. Measured on the first real Orlivka
  // board: BLUE SHARK (27,362 dwt), ZULFIKAR (28,373), MOONBOW (35,106) all
  // had dwt, no summer_draft_m, and statics_checked_at NULL — never asked.
  // That is why 33 of 36 candidates carried "the port draft gate did NOT run".
  assert.ok(/r\.dwt == null \|\| r\.summer_draft_m == null \|\| r\.built_year == null/.test(runSrc),
    "the call site's filter matches ensureStatics' own `missing` test");
  assert.ok(!/return !r \|\| r\.dwt == null;/.test(runSrc),
    "the dwt-only pre-filter is gone");
});

test("ensureStatics' own trigger fires on a hull that has dwt but no draft", async () => {
  const asked: number[] = [];
  const db = {
    from() {
      const chain: Record<string, unknown> = {};
      const self = () => chain as never;
      chain.select = () => self();
      // registry says: sized, but no summer draft, never checked
      chain.in = async () => ({ data: [{ imo: 555, dwt: 28_000, built_year: 2000, summer_draft_m: null, statics_checked_at: null }], error: null });
      chain.update = () => self();
      chain.insert = async () => ({ error: null });
      chain.eq = () => self();
      chain.is = async () => ({ error: null });
      return chain as never;
    },
  } as never;
  const stats = await ensureStatics(db, [555], {
    persist: false, budgetMs: 60_000,
    fetchOne: async (imo) => { asked.push(imo); return { name: "X", dwt: 28_000, builtYear: 2000, draughtMaxM: 10.2 } as never; },
  });
  assert.deepEqual(asked, [555], "a sized hull missing her draft IS asked");
  assert.equal(stats.already_static, 0, "she is not written off as already static");
  assert.equal(stats.resolved.get(555)?.draughtMaxM, 10.2, "and the draft comes back");
});
