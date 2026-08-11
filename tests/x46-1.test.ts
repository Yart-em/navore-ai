/**
 * X46.1(a)/(e)/(g)/(h) — type-first discovery, vendor-pool abort, the
 * circle-read ceiling, the coverage clamp.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sweepAnchors, emptySweepStats } from "../lib/ais/sweep";
import { vendorFetch, vendorPoolSnapshot } from "../lib/ais/vendor-pool";
import type { AisProvider } from "../lib/ais/provider";

const laneRunSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");
const sweepSrc = readFileSync(new URL("../lib/ais/sweep.ts", import.meta.url), "utf8");

// ---------- (a) the boundary is unconditional + the tag persists ----------

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const b: Row = {};
      const chain = () => b;
      for (const m of ["eq", "is", "in", "not", "order", "select", "limit", "range", "upsert", "update", "insert"]) {
        b[m] = (p?: unknown) => {
          if (m === "insert" || m === "upsert") for (const r of Array.isArray(p) ? p : [p]) rows.push(r as never);
          return chain();
        };
      }
      b.maybeSingle = () => Promise.resolve({ data: null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok);
      return b;
    },
  };
  return { client, tables };
}

test("X46.1(a): the dry-cargo boundary runs on EVERY sweep — a cruise ship never registers, the tag persists", async () => {
  const db = fakeDb({ vessels: [], vessel_mmsi_stubs: [], vessel_positions: [] });
  const provider: AisProvider = {
    source: "fixture",
    latestPositions: async () => ({ fixes: [], errors: [] }),
    areaSweep: async (anchor) => ({
      vessels: [
        { imo: 9666001, mmsi: 111, name: "MSC LIRICA", typeText: "Passenger", typeSpecific: "passenger ship", dwt: null, lat: anchor.lat, lon: anchor.lon, draughtM: null, destinationText: null, observedAt: "2026-08-10T00:00:00Z" },
        { imo: 9666002, mmsi: 112, name: "HONEST BULKER", typeText: "Cargo", typeSpecific: "bulk carrier", dwt: null, lat: anchor.lat, lon: anchor.lon, draughtM: null, destinationText: null, observedAt: "2026-08-10T00:00:00Z" },
      ],
      errors: [],
    }),
    vesselInfo: async () => null,
  };
  const stats = emptySweepStats();
  // NOTE: no opts at all — the commissioned sweep's exact historical call shape
  await sweepAnchors(provider, [{ key: "t#0", basin: "t", lat: 10, lon: 10, radiusNm: 25 }], db.client as never, stats);
  assert.equal(stats.filtered_out_type, 1, "the cruise ship dies at the boundary");
  assert.equal(stats.vessels_discovered, 1, "only the bulker is discovered");
  const stub = db.tables.vessels.find((r) => r.imo === 9666002);
  assert.ok(stub, "the bulker registers");
  assert.equal(stub.type_specific, "bulk carrier", "the tag persists on the row (0096)");
  assert.ok(!db.tables.vessels.some((r) => r.imo === 9666001), "MSC LIRICA never enters the registry from a sweep");
});

test("X46.1(a): S3 and the statics buyer read the tag (source pins)", () => {
  assert.ok(laneRunSrc.includes("type_specific"), "the registry read carries the tag");
  assert.ok(laneRunSrc.includes("keepsForDryCargo"), "the client boundary gates the lane");
  assert.ok(laneRunSrc.includes("type gate:"), "the drop is counted and named");
  assert.ok(sweepSrc.includes("type_specific: v.typeSpecific ?? null"), "the stub write persists the tag");
});

// ---------- (e) the waiter honors the caller's deadline ----------

test("X46.1(e): a vendor-pool waiter rejects when its caller's deadline fires — the paid call never starts", async () => {
  const REAL = globalThis.fetch;
  let fetches = 0;
  // saturate the pool: hold every slot with a slow request
  globalThis.fetch = (async () => {
    fetches++;
    await new Promise((r) => setTimeout(r, 120));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    const limit = vendorPoolSnapshot().limit;
    const holders = Array.from({ length: limit }, () => vendorFetch("https://api.datalastic.com/api/v0/stat?api-key=x"));
    // the queued call with a 30 ms deadline — the holders need ~120 ms
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("budget deadline")), 30);
    await assert.rejects(
      vendorFetch("https://api.datalastic.com/api/v0/vessel_info?api-key=x&imo=1", { signal: ac.signal }),
      /deadline|aborted/,
      "the waiter rejects at the deadline",
    );
    await Promise.all(holders);
    assert.equal(fetches, limit, "the queued call never became a fetch");
  } finally {
    globalThis.fetch = REAL;
  }
});

// ---------- (h) the coverage clamp ----------

test("X46.1(h): coverage is a clamped union — re-tiled tiles never double-count past 100%", () => {
  assert.ok(sweepSrc.includes("unionCount"), "the union, not the naive sum");
  assert.ok(sweepSrc.includes("Math.min(100,"), "clamped");
  assert.ok(sweepSrc.includes("coverage clamped"), "the clamp is named when it bites");
});
