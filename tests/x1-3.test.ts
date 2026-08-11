/**
 * X1.3 — the cross-tenant resolver pass (lib/market/cross-tenant.ts). The
 * per-tenant noisy-OR (resolve.ts) and the release worker's EXACT-key
 * contribute() cannot merge the same fixture heard by N desks under a drifted
 * key (one-day laycan drift, or imo-linked at one desk and name+band-keyed at
 * the other). The global pass folds those into ONE market row. Pins:
 *   1. two tenants' identical fixture rows merge to one with corroboration_n=2;
 *   2. conflicting rates are BOTH kept, flagged disputed — the headline is the
 *      higher-confidence claim and a disputed row never aggregates (the cell
 *      reads filter it, source-pinned);
 *   3. under-merging is the safe direction: a laycan outside the window, or
 *      two different imos in one window, never merge; a name-only row across
 *      two imo units is ambiguous, never guessed;
 *   4. a contributor on both rows counts ONCE (the dedupe delete);
 *   5. the chain: the release route fires the stage after a batch that
 *      released rows, and the live reads filter the tombstone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeSupabase } from "./fake-supabase";
import {
  runCrossTenantMerge, planMerges, mergeGroupKey,
  CROSS_TENANT_LAYCAN_WINDOW_DAYS, type MarketFixtureRow,
} from "../lib/market/cross-tenant";

const NOW = new Date("2026-08-11T00:00:00.000Z");

let seq = 0;
function fx(over: Partial<MarketFixtureRow> & { id: string }): MarketFixtureRow {
  const n = ++seq;
  return {
    identity_key: `fx|key:${n}`,
    imo: null, vessel_name: "Med Star", dwt: 56732, vessel_class: "supramax",
    rate_value: null, rate_basis: null, rate_claims: [],
    load_port: "CONSTANTZA", disch_port: "ALEXANDRIA", laycan_from: "2026-08-20",
    subs_status: "on_subs", corroboration_n: 1,
    first_heard_at: "2026-08-09T10:00:00.000Z", release_at: "2026-08-09T22:00:00.000Z",
    is_released: true, released_at: "2026-08-09T22:00:00.000Z",
    sanctions_flag: false,
    ...over,
  };
}
const claim = (rate: number, confidence: number, src: string) => ({ rate, basis: "fio", confidence, heard_at: "2026-08-09T10:00:00.000Z", src });
const contrib = (id: string, rowId: string, hash: string, excluded = false) => ({
  id, market_table: "market_fixtures", market_row_id: rowId,
  contributor_hash: hash, source_table: "fixtures", source_id: `src_${id}`,
  release_at: "2026-08-09T22:00:00.000Z", heard_at: "2026-08-09T10:00:00.000Z",
  excluded_at: excluded ? "2026-08-10T00:00:00.000Z" : null,
});

const canonicalPatch = (writes: { table: string; op: string; row: unknown }[]) =>
  writes.filter((w) => w.table === "market_fixtures" && w.op === "update" && (w.row as Record<string, unknown>).corroboration_n != null)
    .map((w) => w.row as Record<string, unknown>);
const tombstones = (writes: { table: string; op: string; row: unknown }[]) =>
  writes.filter((w) => w.table === "market_fixtures" && w.op === "update" && (w.row as Record<string, unknown>).merged_into != null)
    .map((w) => w.row as Record<string, unknown>);

/* ── 1 · two tenants' identical fixture merges to ONE row, n=2 ───────── */

test("X1.3: two tenants' identical fixture rows merge to one market row with corroboration_n=2", async () => {
  // desk A heard it imo-linked, laycan 08-20, rate 10.0 fio (conf 0.8);
  // desk B heard it name-only, laycan drifted to 08-21, rate 10.1 fio (conf 0.6)
  const A = fx({ id: "fx_a", imo: 9123456, rate_claims: [claim(10.0, 0.8, "tagA")], first_heard_at: "2026-08-09T10:00:00.000Z" });
  const B = fx({ id: "fx_b", vessel_name: "MED STAR ", dwt: 56000, laycan_from: "2026-08-21", rate_claims: [claim(10.1, 0.6, "tagB")], first_heard_at: "2026-08-10T09:00:00.000Z" });
  const { db, writes } = fakeSupabase({
    market_fixtures: [A, B],
    market_contributions: [contrib("mc_1", "fx_a", "\\xaaa"), contrib("mc_2", "fx_b", "\\xbbb")],
    audit_log: [],
  });
  const stats = await runCrossTenantMerge(db, NOW);
  assert.equal(stats.units_merged, 1);
  assert.equal(stats.rows_absorbed, 1);
  assert.equal(stats.contributions_repointed, 1, "desk B's contribution moved to the canonical row");
  assert.equal(stats.contributions_deduped, 0, "two DIFFERENT desks — nobody deduped");

  const canon = canonicalPatch(writes);
  assert.equal(canon.length, 1, "exactly one canonical update");
  assert.equal(canon[0].corroboration_n, 2, "ONE market row, corroboration_n=2 — the X1.3 headline");
  const claims = canon[0].rate_claims as { rate: number; src: string }[];
  assert.equal(claims.length, 2, "both hearings' claims ride the row");
  assert.equal(canon[0].disputed, false, "10.0 vs 10.1 is inside the 3% tolerance — corroboration, not dispute");
  assert.equal(canon[0].rate_value, 10.0, "the higher-confidence claim is the headline");
  assert.equal(canon[0].rate_basis, "fio");
  assert.equal(canon[0].aggregable, true);
  assert.equal(canon[0].first_heard_at, "2026-08-09T10:00:00.000Z", "the earliest hearing owns the row's clock");

  const tombs = tombstones(writes);
  assert.equal(tombs.length, 1);
  assert.equal(tombs[0].merged_into, "fx_a", "the absorbed row names its canonical — tombstoned, never deleted");
  assert.ok(typeof tombs[0].merged_at === "string");
});

/* ── 2 · conflicting rates: both kept, disputed, the low-confidence never aggregates ── */

test("X1.3: conflicting rates are both kept and flagged disputed; the headline is the higher-confidence claim", async () => {
  const A = fx({ id: "fx_a", imo: 9123456, rate_claims: [claim(10.0, 0.6, "tagA")] });
  const B = fx({ id: "fx_b", laycan_from: "2026-08-21", rate_claims: [claim(12.0, 0.9, "tagB")], first_heard_at: "2026-08-10T09:00:00.000Z" });
  const { db, writes } = fakeSupabase({
    market_fixtures: [A, B],
    market_contributions: [contrib("mc_1", "fx_a", "\\xaaa"), contrib("mc_2", "fx_b", "\\xbbb")],
    audit_log: [],
  });
  const stats = await runCrossTenantMerge(db, NOW);
  assert.equal(stats.units_merged, 1);
  assert.equal(stats.disputes_flagged, 1);
  const canon = canonicalPatch(writes)[0];
  const claims = canon.rate_claims as { rate: number }[];
  assert.deepEqual(claims.map((c) => c.rate).sort((a, b) => a - b), [10.0, 12.0], "BOTH rates kept — the conflict is preserved, not averaged");
  assert.equal(canon.disputed, true, "16.7% apart on the same basis — disputed");
  assert.equal(canon.rate_value, 12.0, "the HIGHER-confidence claim is the headline — the lower-confidence one never aggregates");
  assert.equal(canon.aggregable, true, "aggregable is about the known basis…");
});

test("X1.3: …and a disputed row never reaches the cell aggregations (read-path pins)", () => {
  // the cells consume the market plane through THESE reads — every one filters
  // disputed/merged away, so a disputed or tombstoned row cannot aggregate
  for (const [file, needle] of [
    ["../lib/copilot/registry.ts", 'eq("disputed", false)'],
    ["../lib/signals/market-plane-feeds.ts", 'eq("disputed", false)'],
    ["../app/api/signals/verdict/route.ts", 'eq("disputed", false)'],
  ] as const) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(src.includes(needle), `${file}: the aggregation read excludes disputed rows`);
    assert.ok(src.includes('is("merged_into", null)'), `${file}: and excludes tombstoned rows`);
  }
});

/* ── 3 · under-merging is the safe direction ─────────────────────────── */

test("X1.3: a laycan outside the window never merges; two different imos in one window never merge; name-only across them is ambiguous", () => {
  const far = planMerges([
    fx({ id: "a", laycan_from: "2026-08-20" }),
    fx({ id: "b", laycan_from: "2026-08-30" }), // 10 days > ±2-day window
  ]);
  assert.equal(far.units.length, 0, "10 days apart is a different fixture's laycan, not drift");

  const edge = planMerges([
    fx({ id: "a", laycan_from: "2026-08-20" }),
    fx({ id: "b", laycan_from: "2026-08-22" }), // exactly ±2 days
  ]);
  assert.equal(edge.units.length, 1, `the window edge (${CROSS_TENANT_LAYCAN_WINDOW_DAYS} d) still merges`);

  const twoVessels = planMerges([
    fx({ id: "a", imo: 9123456 }),
    fx({ id: "b", imo: 9234567 }), // same name+band, DIFFERENT imo — fix #15 cross-tenant
    fx({ id: "c", imo: null }),    // name-only across two imo units
  ]);
  assert.equal(twoVessels.units.length, 0, "two different hulls sharing a name never become one fixture");
  assert.equal(twoVessels.ambiguous_identity, 1, "the name-only row is counted ambiguous — never guessed");

  const noKey = planMerges([fx({ id: "a", dwt: null }), fx({ id: "b", vessel_name: null }) as MarketFixtureRow]);
  assert.equal(noKey.units.length, 0);
  assert.equal(noKey.skipped_no_key, 2, "no name or no dwt band = no fuzzy key, counted loudly");
  assert.equal(mergeGroupKey({ vessel_name: "X", dwt: null, load_port: "A", disch_port: "B" }), null);
});

/* ── 4 · a contributor on both rows counts ONCE ──────────────────────── */

test("X1.3: the same desk on both hearings dedupes — corroboration counts distinct contributors", async () => {
  const A = fx({ id: "fx_a", imo: 9123456, rate_claims: [claim(10.0, 0.8, "tagA")] });
  const B = fx({ id: "fx_b", laycan_from: "2026-08-21", rate_claims: [claim(10.0, 0.8, "tagA2")] });
  const { db, writes } = fakeSupabase({
    market_fixtures: [A, B],
    // desk "\\xaaa" heard it twice (two extraction paths); desk "\\xbbb" once
    market_contributions: [contrib("mc_1", "fx_a", "\\xaaa"), contrib("mc_2", "fx_b", "\\xaaa"), contrib("mc_3", "fx_b", "\\xbbb")],
    audit_log: [],
  });
  const stats = await runCrossTenantMerge(db, NOW);
  assert.equal(stats.units_merged, 1);
  assert.equal(stats.contributions_deduped, 1, "the double-hearing desk's second contribution is deleted");
  assert.equal(stats.contributions_repointed, 1, "the genuinely-new desk's contribution moves");
  const deletes = writes.filter((w) => w.table === "market_contributions" && w.op === "delete");
  assert.equal(deletes.length, 1);
  const canon = canonicalPatch(writes)[0];
  assert.equal(canon.corroboration_n, 2, "TWO desks corroborate — the double-hearing counts once, never three");
});

/* ── 5 · the chain: fired after a batch that released rows ───────────── */

test("X1.3: the release route fires the stage only after released>0, and release.ts never resurrects a tombstone (source pins)", () => {
  const route = readFileSync(new URL("../app/api/workers/release/route.ts", import.meta.url), "utf8");
  assert.ok(route.includes("cross_tenant: true"), "the self-dispatch body names the stage");
  assert.ok(/stats\.released > 0/.test(route), "conditioned on actual work — a zero-release run fires nothing");
  assert.ok(route.includes("runCrossTenantMerge"), "the stage runs in this worker (no new cron)");
  const release = readFileSync(new URL("../lib/market/release.ts", import.meta.url), "utf8");
  assert.ok(release.includes('.eq("identity_key", key).is("merged_into", null)'),
    "contribute() never writes INTO a tombstone — a contribution keyed like an absorbed row inserts fresh and the next pass re-folds it");
});
