/**
 * X42.33(b)+(l) — statics-on-sight and the shared vendor rate pool:
 * every discovered hull gets sized on sight (written back, NULL-fill only),
 * and every Datalastic call passes one named concurrency ceiling.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { vendorFetch, VENDOR_MAX_CONCURRENCY, vendorPoolSnapshot } from "../lib/ais/vendor-pool";
import { ensureStatics } from "../lib/ais/statics";
import { sweepAnchors, emptySweepStats } from "../lib/ais/sweep";
import type { AisProvider, VesselStatics } from "../lib/ais/provider";

test("X42.33(l): the vendor pool never exceeds the named ceiling, and drains the queue", async () => {
  const REAL = globalThis.fetch;
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  const starts: number[] = [];
  globalThis.fetch = (async () => {
    starts.push(Date.now());
    inFlight++;
    peak = Math.max(peak, inFlight);
    calls++;
    await new Promise((r) => setTimeout(r, 15));
    inFlight--;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    await Promise.all(Array.from({ length: 20 }, () => vendorFetch("https://api.datalastic.com/api/v0/stat?api-key=x")));
    assert.equal(calls, 20);
    assert.ok(peak <= vendorPoolSnapshot().limit, `peak ${peak} ≤ the adaptive limit — unlimited credits ≠ unlimited simultaneous calls`);
    // X50.4: starts are SPACED by the rate gate (the 600/min shape) — the
    // saturation pin of the pure-concurrency era would fail now BY DESIGN;
    // what replaces it: every call lands AND the starts honor the interval.
    const gaps = starts.slice(1).map((t, i) => t - starts[i]);
    assert.ok(gaps.every((g) => g >= 90), `starts spaced ≥ ~100 ms (got ${gaps.slice(0, 5).join(",")}ms…) — the 429-storm class dies at the gate`);
    const snap = vendorPoolSnapshot();
    assert.equal(snap.inFlight, 0);
    assert.equal(snap.waiting, 0, "drained clean");
  } finally {
    globalThis.fetch = REAL;
  }
});

test("X42.34(S4): the vendor pool is AIMD — a 429 halves the limit, success ramps it back", async () => {
  const REAL = globalThis.fetch;
  const before = vendorPoolSnapshot().limit;
  globalThis.fetch = (async () => new Response("rate limited", { status: 429 })) as typeof fetch;
  try {
    await vendorFetch("https://api.datalastic.com/api/v0/stat?api-key=x");
    const after = vendorPoolSnapshot();
    assert.ok(after.limit <= Math.floor(before / 2), `429: ${before} → ${after.limit} (multiplicative back-off, first signal)`);
    assert.ok(after.limit >= 2, "the floor holds");
    assert.ok(after.totalRateLimited > 0, "the back-off leaves a trace");
  } finally {
    globalThis.fetch = REAL;
  }
});

// ---------- a fake db with honest eq/is/in/not/limit + insert/update/upsert ----------

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const b: Record<string, unknown> = {};
      const filters: [string, string, unknown][] = [];
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "is", "in", "gt", "gte", "lt", "lte", "order", "select"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) filters.push([m, String(a), c]); return chain(); };
      }
      b.not = (a?: unknown, _op?: unknown, d?: unknown) => { filters.push(["not", String(a), d]); return chain(); };
      b.limit = (n: number) => { limitN = n; return chain(); };
      const filtered = () => {
        const out = rows.filter((r) => filters.every(([m, col, v]) => {
          if (m === "eq") return String(r[col]) === String(v);
          if (m === "is") return v === null ? r[col] == null : r[col] != null;
          if (m === "not") return v === null ? r[col] != null : String(r[col]) !== String(v);
          if (m === "in") return Array.isArray(v) ? v.map(String).includes(String(r[col])) : true;
          return true;
        }));
        return limitN != null ? out.slice(0, limitN) : out;
      };
      b.maybeSingle = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.single = () => Promise.resolve({ data: filtered()[0] ?? null, error: null });
      b.insert = (p: unknown) => { rows.push(p as never); return chain(); };
      let pendingUpdate: Row | null = null;
      b.update = (p: unknown) => { pendingUpdate = p as Row; return chain(); }; // applied at await-time — filters land AFTER .update() in the supabase chain
      b.upsert = (p: unknown) => { rows.push(p as never); return chain(); };
      b.then = (ok: (v: unknown) => unknown) => {
        if (pendingUpdate) {
          const matched = filtered();
          for (const r of matched) Object.assign(r, pendingUpdate);
          return Promise.resolve({ data: matched, error: null }).then(ok);
        }
        return Promise.resolve({ data: filtered(), error: null }).then(ok);
      };
      return b;
    },
  };
  return { client, tables };
}

const staticsOf = (imo: number, dwt: number | null): VesselStatics => ({
  imo, name: `HULL ${imo}`, dwt, builtYear: 2012, draughtMaxM: 12.1, grossTonnage: 35000, typeSpecific: "Bulk Carrier",
});

test("X42.33(b): statics-on-sight — the starving hull is fetched and written back, NULL-fill only, pay once know forever", async () => {
  const db = fakeDb({
    vessels: [
      { imo: 1001, name: "SIZED", dwt: 63000, built_year: 2011, summer_draft_m: 12.5 },   // already sized — no call
      { imo: 1002, name: "STUB", dwt: null, built_year: null, summer_draft_m: null },     // the starvation case
      // 1003 absent entirely — discovered, never registered
    ],
  });
  const asked: number[] = [];
  const st = await ensureStatics(db.client as never, [1001, 1002, 1003, 1004], {
    fetchOne: async (imo) => { asked.push(imo); return imo === 1004 ? null : staticsOf(imo, 58000); },
  });
  assert.deepEqual(asked.sort(), [1002, 1003, 1004], "only the unsized hulls cost a call");
  assert.equal(st.already_static, 1);
  assert.equal(st.fetched, 2);
  assert.equal(st.vendor_miss, 1);
  assert.equal(st.written, 2);
  const sized = db.tables.vessels.find((r) => r.imo === 1001)!;
  assert.equal(sized.dwt, 63000, "a stored particular is never downgraded by the vendor");
  const stub = db.tables.vessels.find((r) => r.imo === 1002)!;
  assert.equal(stub.dwt, 58000, "the stub's null dwt filled");
  assert.equal(stub.summer_draft_m, 12.1, "draught_max → summer_draft_m");
  const inserted = db.tables.vessels.find((r) => r.imo === 1003)!;
  assert.equal(inserted.dwt, 58000, "the absent hull enters the registry WITH statics");
  assert.equal(inserted.identity_confidence, "ais_statics");
  assert.ok(st.resolved.has(1002) && st.resolved.has(1003));
});

test("X42.33(b): a dry run fetches and resolves in memory but writes NOTHING", async () => {
  const db = fakeDb({ vessels: [{ imo: 1002, name: "STUB", dwt: null }] });
  const st = await ensureStatics(db.client as never, [1002], { persist: false, fetchOne: async (imo) => staticsOf(imo, 58000) });
  assert.equal(st.fetched, 1);
  assert.equal(st.written, 0, "persist:false — the registry untouched");
  assert.equal(db.tables.vessels[0].dwt, null);
  assert.ok(st.resolved.has(1002), "but the caller's in-memory rows still size");
});

test("X42.33(b): the sweep runs statics-on-sight after the anchors — a discovered hull leaves sized", async () => {
  const db = fakeDb({ vessels: [], vessel_mmsi_stubs: [], vessel_positions: [] });
  const provider: AisProvider = {
    source: "fixture",
    latestPositions: async () => ({ fixes: [], errors: [] }),
    areaSweep: async (anchor) => ({
      vessels: [{
        imo: 2001, mmsi: 123456, name: "SWEPT HULL", typeText: "Bulk Carrier", typeSpecific: null,
        dwt: null, lat: anchor.lat, lon: anchor.lon, draughtM: null, destinationText: null,
        observedAt: "2026-08-07T00:00:00Z",
      }],
      errors: [],
    }),
    vesselInfo: async (imo) => staticsOf(imo, 63500),
  };
  const stats = emptySweepStats();
  await sweepAnchors(provider, [{ key: "test#0", basin: "test", lat: 10, lon: 10, radiusNm: 25 }], db.client as never, stats);
  assert.equal(stats.vessels_discovered, 1);
  assert.equal(stats.statics_written, 1, "the swept hull's statics wrote back");
  const row = db.tables.vessels.find((r) => r.imo === 2001)!;
  assert.equal(row.dwt, 63500, "the discovered hull leaves the sweep SIZED — never a band-unverifiable unresolved");
  assert.equal(row.built_year, 2012);
});

test("X42.33(b): a provider without vessel_info skips the stage NAMED, never silently", async () => {
  const db = fakeDb({ vessels: [], vessel_mmsi_stubs: [], vessel_positions: [] });
  const provider: AisProvider = {
    source: "fixture-nostatics",
    latestPositions: async () => ({ fixes: [], errors: [] }),
    areaSweep: async (anchor) => ({
      vessels: [{
        imo: 2002, mmsi: null, name: "UNSIZED", typeText: "Bulk Carrier", typeSpecific: null,
        dwt: null, lat: anchor.lat, lon: anchor.lon, draughtM: null, destinationText: null,
        observedAt: "2026-08-07T00:00:00Z",
      }],
      errors: [],
    }),
  };
  const stats = emptySweepStats();
  await sweepAnchors(provider, [{ key: "test#0", basin: "test", lat: 10, lon: 10, radiusNm: 25 }], db.client as never, stats);
  assert.equal(stats.statics_written ?? 0, 0);
  assert.ok(stats.errors.some((e) => e.includes("no vessel_info")), "the skip is named");
});
