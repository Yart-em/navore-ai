/**
 * X49.4 — damage control (TIRYANDAFIL, 2026-08-13) + the golden-QA loop-3
 * residual #1 (the pro-poll stall, found live: "668 still unasked" flat
 * across 5 slices, one chunk 183 s of vendor contention).
 *
 *   THE REROUTE WORKER (/api/workers/board-reroute, secret-gated, dry-run
 *   default, NO cron — the contact-dedup precedent): over a tenant's OPEN
 *   boards, every persisted candidate's free-position→load-port leg is
 *   re-routed through the PERMANENT sea_route_cache CACHE-ONLY (zero vendor
 *   spend; a miss is reported `unverified`, never routed live), re-timed
 *   with the X49.1 gate arithmetic (seaGateVerdict — reused, never
 *   reimplemented) against the run's cancelling (stated / run-time
 *   synthesized stamp / X49.3-synthesized at the RUN's clock). The damage
 *   list cross-references outreach_log: candidates already CONTACTED
 *   (sent/approved) whose sea ETA cannot make the cancelling are the
 *   retract-first list. An apply stamps enrichment.sea_eta with its basis —
 *   the original GC numbers are never overwritten.
 *
 *   THE STALL FIX: a hull the pro-poll asked AND whose answer landed
 *   WITHOUT draught/destination stayed "missing draught" on her stored fix
 *   forever, so the nearest-first ask set re-asked the SAME hulls every
 *   slice while hundreds never got asked. The fix is a per-RUN exclusion
 *   (answered_empty), threaded through the enrich self-chain exactly like
 *   the depth cursor — per-run only (a later RUN may re-ask: the vendor's
 *   answer can change) and COUNTED in the pro-poll note, never silent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { rerouteBoards } from "../lib/engine/matching/board-reroute";
import { routeCacheKey } from "../lib/ais/sea-route";
import { __resetLaycanDoctrineCache } from "../lib/engine/matching/laycan-inference";
import {
  selectProPollCohort, proPollBudgeted, proPollAskSet,
  type ProPollCohortEntry,
} from "../lib/engine/matching/lane-run";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const DAY_MS = 86_400_000;

/* ── the stub db (the qa-loop3 fakeDb pattern, + update + real ordering) ── */

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const ops: ((rs: Row[]) => Row[])[] = [];
      const apply = () => ops.reduce((rs, f) => f(rs), [...rows]);
      const b: Record<string, (...args: any[]) => unknown> = {};
      b.select = () => b;
      b.eq = (c: string, v: unknown) => { ops.push((rs) => rs.filter((r) => r[c] === v)); return b; };
      b.in = (c: string, vs: unknown[]) => { ops.push((rs) => rs.filter((r) => vs.includes(r[c]))); return b; };
      b.ilike = (c: string, pat: string) => {
        const re = new RegExp("^" + pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".") + "$", "i");
        ops.push((rs) => rs.filter((r) => re.test(String(r[c] ?? ""))));
        return b;
      };
      b.is = (c: string, v: unknown) => { ops.push((rs) => rs.filter((r) => (r[c] ?? null) === v)); return b; };
      for (const m of ["not", "range", "gte", "lte", "lt", "gt", "neq"]) b[m] = () => b;
      b.order = (c: string, dir?: { ascending?: boolean }) => {
        const asc = dir?.ascending !== false;
        ops.push((rs) => [...rs].sort((x, y) => (String(x[c] ?? "") < String(y[c] ?? "") ? -1 : 1) * (asc ? 1 : -1)));
        return b;
      };
      b.limit = (n: number) => { ops.push((rs) => rs.slice(0, n)); return b; };
      b.maybeSingle = () => Promise.resolve({ data: apply()[0] ?? null, error: null });
      b.update = (payload: Row) => ({
        eq: (c: string, v: unknown) => {
          for (const r of rows) if (r[c] === v) Object.assign(r, payload);
          return Promise.resolve({ error: null });
        },
      });
      b.insert = (p: unknown) => { for (const r of Array.isArray(p) ? p : [p]) rows.push(r as Row); return Promise.resolve({ data: null, error: null }); };
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: apply(), error: null }).then(ok);
      return b;
    },
  };
  return { client: client as never, tables };
}

/** a fetch spy + a configured vendor key: if any fetch fires, cacheOnly is
 *  not doing its job — the worker may NOT spend vendor money */
function fetchSpy() {
  const REAL = globalThis.fetch;
  const savedKey = process.env.DATALASTIC_API_KEY;
  process.env.DATALASTIC_API_KEY = "test-key";
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("the reroute worker may NOT spend vendor — cacheOnly forbids the fetch"); }) as typeof fetch;
  return {
    calls: () => calls,
    restore: () => {
      globalThis.fetch = REAL;
      if (savedKey === undefined) delete process.env.DATALASTIC_API_KEY;
      else process.env.DATALASTIC_API_KEY = savedKey;
    },
  };
}

/* ── the TIRYANDAFIL fixture (the SOW's own numbers) ────────────────────── */

const TUAPSE = { lat: 44.1, lon: 39.08 };
const SUEZ_WAYPOINTS: [number, number][] = [
  [91.72, 22.15], [80.0, 10.0], [43.0, 12.5], [32.5, 29.95], [32.35, 31.25],
  [29.5, 34.9], [31.0, 39.0], [37.0, 44.0], [39.08, 44.1],
];
const RUN_AT = "2026-08-13T12:00:00.000Z";
const DOCTRINE = [{ term: "spot", mode: "offset_days", days_from: 0, days_to: 10 }];

function tiryandafilTables() {
  return {
    matching_runs: [{
      id: "run-1", tenant_id: "t1", cargo_order_id: "ord-1", created_at: RUN_AT,
      requirement: { load_port: "RUTUA", load_coords: TUAPSE, laycan_from: null, laycan_to: null, lane: "x40" },
      stages: { band: { min_dwt: 60000, max_dwt: 65000 } },
    }],
    cargo_orders: [{
      id: "ord-1", tenant_id: "t1", status: "active", laycan_to: null,
      terms: { raw: "30,000 mt barley Tuapse — laycan: spot, bss vessel's dates" },
      load_port: "RUTUA", load_lat: TUAPSE.lat, load_lon: TUAPSE.lon,
    }],
    laycan_doctrine: [...DOCTRINE],
    matching_candidates: [
      {
        // the GC-flavored board row: free 17 Aug at her discharge, GC 2,913 nm
        // → the old board's eta 28 Aug (17 + 2913/288 + 1); by sea 5,286 via
        // Suez the gate's math says ~6 Sep — vs the synthesized cancelling 23 Aug
        id: "cand-1", run_id: "run-1", tenant_id: "t1", imo: 9000491, name: "TIRYANDAFIL",
        eta_date: "2026-08-28", ballast_nm: 2913,
        enrichment: { free_at: "2026-08-28", lanes: { contact_ids: ["ct-1"], company_ids: ["co-1"] } },
      },
      {
        // the SOZON-class control: a short Black Sea hop keeps her short ETA
        id: "cand-2", run_id: "run-1", tenant_id: "t1", imo: 9000492, name: "SOZON",
        eta_date: "2026-08-16", ballast_nm: 680,
        enrichment: { free_at: "2026-08-16", lanes: { contact_ids: [], company_ids: [] } },
      },
    ],
    vessel_positions: [
      // a NEWER fix (after the run) with nothing declared — the as-of-run pick
      // must look past it to the fix the run actually saw
      { imo: 9000491, lat: 43.0, lon: 32.0, destination_text: null, observed_at: "2026-08-14T06:00:00.000Z" },
      { imo: 9000491, lat: 21.5, lon: 91.7, destination_text: "CHT ANCHORAGE EAST", observed_at: "2026-08-13T06:00:00.000Z" },
      { imo: 9000492, lat: 44.6, lon: 37.9, destination_text: null, observed_at: "2026-08-12T00:00:00.000Z" },
    ],
    dest_resolutions: [{
      normalized_text: "cht anchorage east", code: "BDCGP", lat: null, lon: null,
      purpose: "discharge_or_loading", reason: "Chittagong read", model_id: "m",
    }],
    sea_route_cache: [
      { route_key: routeCacheKey({ unlocode: "BDCGP" }, TUAPSE), distance_nm: 5286, distance_km: null, waypoints: SUEZ_WAYPOINTS },
      { route_key: routeCacheKey({ lat: 44.6, lon: 37.9 }, TUAPSE), distance_nm: 700, distance_km: null, waypoints: [[37.9, 44.6], [39.08, 44.1]] },
    ],
    outreach_log: [
      { imo: 9000491, tenant_id: "t1", counterparty_id: "co-1", status: "sent", sent_at: "2026-08-13T15:00:00.000Z", cargo_order_id: "ord-1" },
      // a DIFFERENT stem's outreach never cross-references this board
      { imo: 9000491, tenant_id: "t1", counterparty_id: "co-1", status: "sent", sent_at: "2026-08-10T00:00:00.000Z", cargo_order_id: "ord-else" },
      // proposed is NOT contacted — only sent/approved are
      { imo: 9000492, tenant_id: "t1", counterparty_id: "co-1", status: "proposed", sent_at: null, cargo_order_id: "ord-1" },
    ],
    companies: [{ id: "co-1", name: "Seaspan Brokers" }],
    contacts: [{ id: "ct-1", name: "Yannis P" }],
    port_aliases: [] as Row[],
    ports: [] as Row[],
  };
}

test("X49.4: cache-hit recompute — the sea ETA with the X49.1 math, the understatement named, the contacted-infeasible hull on the retract list (dry run writes nothing)", async () => {
  __resetLaycanDoctrineCache();
  const db = fakeDb(tiryandafilTables() as Record<string, Row[]>);
  const spy = fetchSpy();
  try {
    const s = await rerouteBoards(db.client, "t1", { dryRun: true, since: "2026-08-01T00:00:00.000Z", now: new Date("2026-08-14T00:00:00.000Z") });
    assert.equal(spy.calls(), 0, "zero vendor spend — cacheOnly, a miss is the answer");
    assert.equal(s.boards_scanned, 1);
    assert.equal(s.candidates_rechecked, 2);
    assert.equal(s.cache_hits, 2, "both legs answered from the permanent cache");
    assert.equal(s.cache_misses_unverified, 0);
    assert.equal(s.boards_inert, 0, "the spot text synthesizes the cancelling at the RUN's clock");
    // the cancelling: stated nowhere, no run-time stamp → X49.3-synthesized
    // anchored at the run (13 Aug + today+10 → 23 Aug), never at today
    assert.equal(s.boards[0].cancelling, "2026-08-23");
    assert.equal(s.boards[0].cancelling_source, "synthesized");

    // the retract-first list: TIRYANDAFIL, contacted (sent), cannot make it by sea
    assert.equal(s.contacted, 1, "only sent/approved on THIS stem count — the proposed row and the other-order row do not");
    assert.equal(s.contacted_infeasible, 1);
    assert.equal(s.retract.length, 1);
    const r = s.retract[0];
    assert.equal(r.name, "TIRYANDAFIL");
    assert.equal(r.company, "Seaspan Brokers", "the desk sees WHO was written to");
    assert.deepEqual(r.contacts, ["Yannis P"]);
    assert.equal(r.outreach_status, "sent");
    assert.equal(r.sea_eta_iso, "2026-09-06", "the X49.1 acceptance figure: free 17 Aug + 5,286 sea-nm at 12 kn + 1 d buffer + 1 d Suez toll → ~6 Sep");
    assert.equal(r.sea_eta_source, "sea_cache");
    assert.equal(r.stored_eta, "2026-08-28", "the GC-flavored ETA the board quoted");
    assert.equal(r.cancelling, "2026-08-23");
    assert.equal(r.understated_nm, 2373, "5,286 sea − 2,913 GC");
    assert.ok(r.understated_days! > 9 && r.understated_days! < 10, `~9.2 d optimistic, got ${r.understated_days}`);
    assert.ok(r.basis.includes("5,286") && r.basis.includes("Suez convoy +1 d"), "the gate's own basis line, verbatim");
    assert.ok(r.basis.includes("BDCGP"), "the as-of-run origin — her discharge, not the newer fix's empty read");

    // the understatement count: TIRYANDAFIL optimistic, SOZON clean
    assert.equal(s.optimistic, 1);
    assert.deepEqual(s.boards[0].optimistic_names, ["TIRYANDAFIL"]);

    // DRY RUN: nothing written — no sea_eta anywhere
    for (const c of db.tables.matching_candidates) {
      assert.equal((c.enrichment as Row).sea_eta ?? null, null, "dry-run writes nothing");
    }
    assert.equal(s.applied, 0);
  } finally {
    spy.restore();
  }
});

test("X49.4: a cache miss is UNVERIFIED — zero fetch, no verdict on an assumed number, and a contacted hull is NOT retracted on it", async () => {
  __resetLaycanDoctrineCache();
  const tables = tiryandafilTables() as Record<string, Row[]>;
  // FAR-MISS: anchored off Gibraltar — no cache row for her leg; contacted
  tables.matching_candidates.push({
    id: "cand-3", run_id: "run-1", tenant_id: "t1", imo: 9000494, name: "FAR-MISS",
    eta_date: "2026-08-25", ballast_nm: 1600,
    enrichment: { free_at: "2026-08-25", lanes: { contact_ids: [], company_ids: [] } },
  });
  tables.vessel_positions.push({ imo: 9000494, lat: 36.0, lon: -5.5, destination_text: null, observed_at: "2026-08-12T00:00:00.000Z" });
  tables.outreach_log.push({ imo: 9000494, tenant_id: "t1", counterparty_id: "co-1", status: "approved", sent_at: "2026-08-13T16:00:00.000Z", cargo_order_id: "ord-1" });
  const db = fakeDb(tables);
  const spy = fetchSpy();
  try {
    // APPLY mode — the stamp is the only way to inspect the miss's verdict
    const s = await rerouteBoards(db.client, "t1", { dryRun: false, since: "2026-08-01T00:00:00.000Z", now: new Date("2026-08-14T00:00:00.000Z") });
    assert.equal(spy.calls(), 0, "the miss made NO fetch — cacheOnly holds inside the worker");
    assert.equal(s.cache_misses_unverified, 1, "the miss is counted, named");
    assert.equal(s.corridor_assumed, 1, "coords were held — the corridor estimate rides the stamp for information only");
    assert.equal(s.contacted, 2, "FAR-MISS's approved row counts as contacted");
    assert.equal(s.contacted_infeasible, 1, "still exactly one retract: an assumed number NEVER retracts a citation");
    assert.equal(s.retract.length, 1);
    assert.equal(s.optimistic, 1, "no optimistic finding on an assumed number either");
    const stamp = (db.tables.matching_candidates.find((c) => c.name === "FAR-MISS")!.enrichment as Row).sea_eta as Row;
    assert.ok(stamp, "the apply stamped her too");
    assert.equal(stamp.verdict, "unverified");
    assert.equal(stamp.source, "assumed_corridor");
    assert.equal(stamp.eta_iso, null, "no ETA — the X49.1 message-surface doctrine holds on the repair stamp");
    assert.ok(String(stamp.basis).includes("assumed"), "the basis labels the estimate assumed");
  } finally {
    spy.restore();
  }
});

test("X49.4: apply stamps enrichment.sea_eta with its basis — the original GC numbers and the other enrichment keys are NEVER touched", async () => {
  __resetLaycanDoctrineCache();
  const db = fakeDb(tiryandafilTables() as Record<string, Row[]>);
  const spy = fetchSpy();
  try {
    const s = await rerouteBoards(db.client, "t1", { dryRun: false, since: "2026-08-01T00:00:00.000Z", now: new Date("2026-08-14T00:00:00.000Z") });
    assert.equal(s.applied, 2);
    const cand = db.tables.matching_candidates.find((c) => c.name === "TIRYANDAFIL")!;
    assert.equal(cand.eta_date, "2026-08-28", "the original GC ETA column stands — history stays");
    assert.equal(cand.ballast_nm, 2913, "the original GC ballast stands");
    const enr = cand.enrichment as Row;
    assert.equal(enr.free_at, "2026-08-28", "the enrichment's own free_at stands");
    assert.deepEqual((enr.lanes as Row).contact_ids, ["ct-1"], "the other enrichment keys are merged, never clobbered");
    const stamp = enr.sea_eta as Row;
    assert.equal(stamp.eta_iso, "2026-09-06");
    assert.equal(stamp.source, "sea_cache");
    assert.equal(stamp.sea_nm, 5286);
    assert.equal(stamp.toll_days, 1, "the Suez toll, waypoint-firm");
    assert.equal(stamp.verdict, "misses");
    assert.equal(stamp.cancelling, "2026-08-23");
    assert.equal(stamp.cancelling_source, "synthesized");
    assert.deepEqual(stamp.understated, { nm: 2373, days: 9.2 });
    assert.equal(stamp.worker, "board-reroute");
    assert.equal(stamp.sow, "X49.4");
    // SOZON makes it — the control holds under the same arithmetic
    const sozon = (db.tables.matching_candidates.find((c) => c.name === "SOZON")!.enrichment as Row).sea_eta as Row;
    assert.equal(sozon.verdict, "makes");
    assert.equal(sozon.toll_days, 0, "a Black Sea hull never routes via Suez — the region-logic bug stays dead");
  } finally {
    spy.restore();
  }
});

test("X49.4: a stated cancelling wins; nothing stated or synthesizable counts the board INERT — never a silent pass", async () => {
  __resetLaycanDoctrineCache();
  const tables = {
    matching_runs: [
      { id: "run-stated", tenant_id: "t1", cargo_order_id: "ord-stated", created_at: RUN_AT,
        requirement: { load_port: "RUTUA", load_coords: TUAPSE, laycan_from: "2026-08-15", laycan_to: "2026-08-30" }, stages: {} },
      { id: "run-inert", tenant_id: "t1", cargo_order_id: "ord-inert", created_at: RUN_AT,
        requirement: { load_port: "RUTUA", load_coords: TUAPSE, laycan_from: null, laycan_to: null }, stages: {} },
    ],
    cargo_orders: [
      { id: "ord-stated", tenant_id: "t1", status: "active", laycan_to: "2026-08-30", terms: {}, load_port: "RUTUA", load_lat: TUAPSE.lat, load_lon: TUAPSE.lon },
      { id: "ord-inert", tenant_id: "t1", status: "active", laycan_to: null, terms: { raw: "laycan first half Oct subject stem" }, load_port: "RUTUA", load_lat: TUAPSE.lat, load_lon: TUAPSE.lon },
    ],
    laycan_doctrine: [...DOCTRINE],
    matching_candidates: [
      { id: "cand-s", run_id: "run-stated", tenant_id: "t1", imo: 9000492, name: "SOZON-S", eta_date: "2026-08-16", ballast_nm: 680, enrichment: { free_at: "2026-08-16" } },
      { id: "cand-i", run_id: "run-inert", tenant_id: "t1", imo: 9000492, name: "SOZON-I", eta_date: "2026-08-16", ballast_nm: 680, enrichment: { free_at: "2026-08-16" } },
    ],
    vessel_positions: [
      { imo: 9000492, lat: 44.6, lon: 37.9, destination_text: null, observed_at: "2026-08-12T00:00:00.000Z" },
    ],
    sea_route_cache: [
      { route_key: routeCacheKey({ lat: 44.6, lon: 37.9 }, TUAPSE), distance_nm: 700, distance_km: null, waypoints: [[37.9, 44.6], [39.08, 44.1]] },
    ],
    outreach_log: [] as Row[], companies: [] as Row[], contacts: [] as Row[],
    dest_resolutions: [] as Row[], port_aliases: [] as Row[], ports: [] as Row[],
  };
  const db = fakeDb(tables as Record<string, Row[]>);
  const spy = fetchSpy();
  try {
    const s = await rerouteBoards(db.client, "t1", { dryRun: false, since: "2026-08-01T00:00:00.000Z" });
    assert.equal(s.boards_scanned, 2);
    assert.equal(s.boards_inert, 1, "no stated cancelling, no spot/prompt term — the gate could not cancel, counted");
    const stated = s.boards.find((b) => b.run_id === "run-stated")!;
    assert.equal(stated.cancelling, "2026-08-30");
    assert.equal(stated.cancelling_source, "stated");
    const inertStamp = (db.tables.matching_candidates.find((c) => c.name === "SOZON-I")!.enrichment as Row).sea_eta as Row;
    assert.equal(inertStamp.verdict, "inert", "the stamp says the gate could not cancel — never read as passed");
    const statedStamp = (db.tables.matching_candidates.find((c) => c.name === "SOZON-S")!.enrichment as Row).sea_eta as Row;
    assert.equal(statedStamp.verdict, "makes");
    // a closed order is not an OPEN board — skipped, named
    db.tables.cargo_orders.push({ id: "ord-closed", tenant_id: "t1", status: "fixed", laycan_to: null, terms: {}, load_port: "RUTUA", load_lat: 44.1, load_lon: 39.08 });
    db.tables.matching_runs.push({ id: "run-closed", tenant_id: "t1", cargo_order_id: "ord-closed", created_at: RUN_AT, requirement: {}, stages: {} });
    const s2 = await rerouteBoards(db.client, "t1", { dryRun: true, since: "2026-08-01T00:00:00.000Z" });
    assert.equal(s2.boards_skipped_not_open, 1);
  } finally {
    spy.restore();
  }
});

/* ── Item 2 — the pro-poll answered_empty stall (loop-3 residual #1) ────── */

const STALL_CENTER = { lat: 44.6, lon: 37.9 };

test("loop-3 residual #1: an answered-empty hull leaves the ask set for the run's remaining slices — counted, never silent; a hull never asked is still asked", () => {
  const fixes = new Map<number, { lat: number; lon: number; draught_m: number | null; destination_text: string | null }>([
    [1, { lat: 44.62, lon: 37.92, draught_m: null, destination_text: null }], // asked slice 1, answered WITHOUT the fields — still missing on the stored fix
    [2, { lat: 44.68, lon: 37.98, draught_m: null, destination_text: null }], // never asked
  ]);
  const sized = new Map<number, { name: string | null; dwt: number | null }>([
    [1, { name: "EMPTY-ANSWER", dwt: 64000 }], [2, { name: "NEVER-ASKED", dwt: 64000 }],
  ]);
  const args = { center: STALL_CENTER, bandMinDwt: 62000, edgeCeilingDwt: 75000 };
  // slice 2: the stored fixes are UNCHANGED for both (the stall's shape) —
  // the cohort selection still sees both as missing…
  const cohort = selectProPollCohort(fixes, sized, args);
  assert.deepEqual(cohort.map((c) => c.imo), [1, 2], "the stored fix alone cannot drop her — that WAS the stall");
  // …but the chain-carried answered_empty set excludes her from the ask
  const { ask, excluded } = proPollAskSet(cohort, new Set([1]));
  assert.deepEqual(ask.map((c) => c.imo), [2], "she is never re-asked this run — the remaining slices reach the unasked hulls");
  assert.deepEqual(excluded.map((c) => c.imo), [1], "the exclusion is returned for the count — visible, never silent");
  // a fresh RUN (the set starts empty) re-asks her — the vendor's answer can change
  const fresh = proPollAskSet(cohort, new Set());
  assert.deepEqual(fresh.ask.map((c) => c.imo), [1, 2], "the exclusion is per-RUN only — it never leaks across runs");
});

test("loop-3 residual #1: the budget driver aggregates answered_empty from the poll seam", async () => {
  const ask: ProPollCohortEntry[] = Array.from({ length: 4 }, (_, i) => ({
    imo: 100 + i, name: `H${i}`, nm: i, missing: ["draught"],
  }));
  const r = await proPollBudgeted(ask, {
    budgetMs: 60_000, chunk: 2,
    poll: async (imos) => ({
      fixes: imos.length, errors: [],
      // the first chunk's answers landed empty for one hull; the second chunk's carried the fields
      answered_empty: imos.includes(100) ? [100] : [],
    }),
  });
  assert.equal(r.asked, 4);
  assert.equal(r.answered_empty, 1, "the count rides the stats — the note names it");
  // a seam that predates the field (loop-2 stubs) still works — zero, not undefined
  const legacy = await proPollBudgeted(ask.slice(0, 2), { budgetMs: 60_000, chunk: 2, poll: async (imos) => ({ fixes: imos.length, errors: [] }) });
  assert.equal(legacy.answered_empty, 0);
});

test("X49.4 + loop-3 residual #1 wiring pins: the worker's shape, the cache-only reuse, the chain threading, no cron", () => {
  const route = read("../app/api/workers/board-reroute/route.ts");
  const core = read("../lib/engine/matching/board-reroute.ts");
  const lane = read("../lib/engine/matching/lane-run.ts");
  const worker = read("../lib/ais/worker.ts");
  const tonnageRoute = read("../app/api/workers/tonnage-lane/route.ts");

  // the worker route: the contact-dedup precedent, exactly
  assert.match(route, /x-ingest-secret/, "the ingest-secret gate");
  assert.match(route, /dry_run: z\.boolean\(\)\.optional\(\)/);
  assert.match(route, /dryRun: parsed\.data\.dry_run \?\? true/, "DEFAULT DRY RUN — an apply is an explicit choice");
  assert.match(route, /withHeartbeat\("board-reroute"/, "the heartbeat lands under the worker's own name");
  assert.doesNotMatch(route, /export\s+async\s+function\s+GET/, "no cron-shaped GET — nothing for vercel.json to call");
  const crons = (JSON.parse(read("../vercel.json")) as { crons: { path: string }[] }).crons;
  assert.ok(!crons.some((c) => c.path.includes("board-reroute")), "one-off, no cron — fired by ops");
  const anomaliesSrc = read("../app/api/ops/anomalies/route.ts");
  const registered = [...anomaliesSrc.matchAll(/\{\s*worker:\s*"([^"]+)",\s*cron:/g)].map((m) => m[1]);
  assert.ok(!registered.includes("board-reroute"), "not in WORKERS — the registry IS vercel.json's cron list (parity is enforced)");

  // the reuse pins: the X49.1 arithmetic and the cache-only read — never a reimplementation
  assert.ok(core.includes('from "./sea-gate"') && core.includes("seaGateVerdict({"), "the gate's own arithmetic, reused");
  assert.ok(core.includes("{ cacheOnly: true }"), "the worker may NOT spend vendor — a miss is unverified");
  assert.ok(core.includes("synthesizeCancelling(db"), "the X49.3 synthesis, reused — anchored at the run's clock");
  assert.ok(core.includes('worker: "board-reroute"'), "the stamp names its author");
  assert.ok(core.includes("enrichment: { ...enr, sea_eta: stamp }"), "the merge never clobbers the enrichment's other keys");

  // the stall fix: the exclusion rides the phase calls like the depth cursor
  assert.ok(worker.includes("answered_empty_imos"), "the ais worker names the empty pro answers");
  assert.ok(worker.includes("if (opts.pro)"), "pro batches only — the cron path never carries it");
  assert.ok(lane.includes("proPollAskSet(cohort"), "the ask set excludes them");
  // X55.4: the dispatch payload is retired with the relay — the exclusion now
  // rides the RESPONSE's `next` spec, which the driving loop passes back
  assert.ok(lane.includes("answered_empty: answeredEmptyUnion.slice(0, 2000)"), "the exclusion rides the drive-forward `next` spec");
  assert.ok(lane.includes('next: { phase: "enrich", depth: 0, lane_slice: 0 }'), "the start phase's `next` carries NO set — a fresh run re-asks (per-run only)");
  assert.ok(lane.includes("answered_empty EXCLUDED") || lane.includes("answered_empty this slice"), "the note counts it — the stall is visible, never silent");
  assert.match(tonnageRoute, /answered_empty: z\.array\(z\.number\(\)\.int\(\)\.positive\(\)\)\.max\(2000\)\.optional\(\)/, "the route's schema admits the set");
});
