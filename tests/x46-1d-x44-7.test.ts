/**
 * X46.1(d) + X44.7 — the platform-held dispatch with the ack on the record,
 * and the persistent basin fleets.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { laneChainsDue, CHAIN_NEVER_FIRED_MS, CHAIN_STALL_MS, type ChainIntentRow } from "../lib/watcher/run";
import { recordBasinPresence, basinForPoint } from "../lib/ais/basin-fleets";
import { CAPABILITY_REGISTRY } from "../lib/copilot/registry";

const NOW = new Date("2026-08-11T12:00:00Z");
const intent = (over: Partial<ChainIntentRow>): ChainIntentRow => ({
  id: "i1", tenant_id: "t", cargo_order_id: "o1",
  next_phase: "price", next_depth: 0,
  last_phase_at: new Date(NOW.getTime() - 3 * 60_000).toISOString(),
  dispatch_confirmed_at: null, resurrections: 0, ...over,
});

test("X46.1(d): a never-confirmed hop refires at 2 min; a confirmed one waits the 16-min stall", () => {
  // never fired, 3 min old → DUE NOW (was: 16 min of dead time per lost flip)
  assert.equal(laneChainsDue([intent({})], NOW).length, 1, "never-fired past 2 min → refire fast");
  // confirmed, 3 min old → still alive, not due
  const confirmed = intent({ dispatch_confirmed_at: new Date(NOW.getTime() - 2 * 60_000).toISOString() });
  assert.equal(laneChainsDue([confirmed], NOW).length, 0, "a confirmed hop's successor may still be running");
  // confirmed, 17 min old → stalled, due
  const stalled = intent({ dispatch_confirmed_at: new Date(NOW.getTime() - 16 * 60_000).toISOString(), last_phase_at: new Date(NOW.getTime() - 17 * 60_000).toISOString() });
  assert.equal(laneChainsDue([stalled], NOW).length, 1, "the 16-min stall is for started-then-died");
  assert.equal(laneChainsDue([intent({ next_phase: "done" })], NOW).length, 0, "done never resurrects");
  assert.equal(laneChainsDue([intent({ resurrections: 4 })], NOW).length, 0, "the resurrection cap holds");
  assert.ok(CHAIN_NEVER_FIRED_MS < CHAIN_STALL_MS);
});

// ---------- X44.7 the book ----------

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const filters: [string, string, unknown][] = [];
      const b: Row = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "is", "in", "not", "order", "select", "limit"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (!["order", "select"].includes(m)) filters.push([m, String(a), c]); return chain(); };
      }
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
      b.insert = (p: unknown) => { for (const r of Array.isArray(p) ? p : [p]) rows.push(r as never); return chain(); };
      let pendingUpdate: Row | null = null;
      b.update = (p: unknown) => { pendingUpdate = p as Row; return chain(); };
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

test("X44.7: presence accrues to the book — newcomers diff out, first_seen never moves, sightings count", async () => {
  const db = fakeDb({
    sweep_geometry: [{ key: "bsea", lat: 44.5, lon: 29.0, radius_nm: 200, enabled: true }],
    basin_fleets: [],
  });
  const first = await recordBasinPresence(db.client as never, [
    { imo: 9001, basin: "bsea", at: "2026-08-01T10:00:00Z" },
    { imo: 9002, basin: "bsea", at: "2026-08-01T10:00:00Z" },
  ]);
  assert.deepEqual(first.newcomers.sort(), [9001, 9002], "both are newcomers on first sighting");
  const second = await recordBasinPresence(db.client as never, [{ imo: 9001, basin: "bsea", at: "2026-08-05T10:00:00Z" }]);
  assert.deepEqual(second.newcomers, [], "a member is not a newcomer");
  const row = db.tables.basin_fleets.find((r) => r.imo === 9001)!;
  assert.equal(row.first_seen, "2026-08-01T10:00:00Z", "first_seen never moves");
  assert.equal(row.last_seen, "2026-08-05T10:00:00Z");
  assert.equal(row.sightings, 2, "the count accrues");
});

test("X44.7: the basin resolves to the nearest watched circle, and the seat's read is registered", async () => {
  const db = fakeDb({
    sweep_geometry: [
      { key: "bsea-wide", lat: 44.5, lon: 29.0, radius_nm: 300, enabled: true },
      { key: "sulina-roads", lat: 44.6, lon: 29.4, radius_nm: 40, enabled: true },
    ],
  });
  const basin = await basinForPoint(db.client as never, 44.62, 29.38);
  assert.equal(basin, "sulina-roads", "the tighter circle wins on overlap");
  assert.equal(await basinForPoint(db.client as never, 10, 10), null, "open ocean is no basin");
  assert.ok(CAPABILITY_REGISTRY.some((c) => c.name === "basin_fleet_read"), "the seat can ask who trades a basin");
});

test("golden-QA R2 loop 3: a status-less fix inside an anchorage reads idle-at-rest, never quarantined", async () => {
  const { runTonnageLane } = await import("../lib/engine/matching/x40-lane");
  const order = { qty_mt: 25000, tolerance: 0.1, option_direction: "owners", load_port: "RUNVS", disch_port: "TNBIZ", laycan_from: "2026-08-12", laycan_to: "2026-08-30", stowage_factor: 1.33 };
  const fleet = [
    { imo: 9159050, name: "NEW VICTORY", dwt: 26516, built_year: 1997, confidence: 0.8,
      position: { lat: 44.13, lon: 36.51, status: null, draught_m: null, destination_text: null } },
  ];
  const env = {
    now: new Date("2026-08-12T00:00:00Z"), service_speed_kn: 12, routeNm: () => 1533,
    basinFor: () => null,
    nearPortFor: () => ({ code: "RUNVS", nm: 4.2 }),
    bunkerPrice: () => ({ usd: 600, basis: "t" }), indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 16000, basis: "t" }), classHire: () => ({ hire_usd_day: 15000, basis: "t" }),
    warRisk: () => ({ usd: 0, basis: "t" }), portCosts: () => ({ usd: 90000, basis: "t" }),
    riskZone: () => ({ level: null, note: "t" }),
  };
  const r = await runTonnageLane(order as never, fleet as never, env as never);
  const row = [...r.candidates, ...r.unpriced].find((c) => c.name === "NEW VICTORY");
  assert.ok(row, "the golden board's #1 is listed — a bare fix at the anchorage is idle-at-rest");
  assert.ok(row.flags.some((f) => f.includes("no status field")), "the status-less read is named on the row");
});

test("X47.D.32(b): SEA PEARL S — underway with dest 'ORDER' lifts to open-at-fix with an inferred date", async () => {
  const { runTonnageLane } = await import("../lib/engine/matching/x40-lane");
  const order = { qty_mt: 25000, tolerance: 0.1, option_direction: "owners", load_port: "RUNVS", disch_port: "TNBIZ", laycan_from: "2026-08-12", laycan_to: "2026-08-30", stowage_factor: 1.33 };
  const fleet = [
    { imo: 9197935, name: "SEA PEARL S", dwt: 29952, built_year: 1999, confidence: 0.8,
      position: { lat: 44.6, lon: 37.3, status: "underway", draught_m: null, destination_text: "ORDER", fix_age_d: 1.0 } },
  ];
  const env = {
    now: new Date("2026-08-12T00:00:00Z"), service_speed_kn: 12, routeNm: () => 1533,
    basinFor: () => null, nearPortFor: () => null,
    bunkerPrice: () => ({ usd: 600, basis: "t" }), indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 16000, basis: "t" }), classHire: () => ({ hire_usd_day: 15000, basis: "t" }),
    warRisk: () => ({ usd: 0, basis: "t" }), portCosts: () => ({ usd: 90000, basis: "t" }),
    riskZone: () => ({ level: null, note: "t" }),
  };
  const r = await runTonnageLane(order as never, fleet as never, env as never);
  const row = [...r.candidates, ...r.unpriced].find((c) => c.name === "SEA PEARL S");
  assert.ok(row, "the pinned golden regression is aboard — an underway open marker lifts");
  assert.ok(row.free_at != null, "and dated (the named inference)");
  assert.ok(row.flags.some((f) => f.includes("OPEN marker") && f.includes("underway")), "the lift is named on the row");
});

test("X47.D.33(d): on a capped stem, an over-band hull is EDGE — the intake limit never flips the cohort", async () => {
  const { runTonnageLane } = await import("../lib/engine/matching/x40-lane");
  const order = { qty_mt: 25000, tolerance: 0.1, option_direction: "owners", load_port: "RUNVS", disch_port: "TNBIZ", laycan_from: "2026-08-12", laycan_to: "2026-08-30", stowage_factor: 1.33 };
  const fleet = [
    { imo: 9159050, name: "MSC ANDRIANA III", dwt: 33871, built_year: 1997, confidence: 0.8,
      position: { lat: 44.6, lon: 37.3, status: "underway", draught_m: null, destination_text: "ORDER" } },
    { imo: 9197935, name: "SEA PEARL S", dwt: 29952, built_year: 1999, confidence: 0.8,
      position: { lat: 44.6, lon: 37.3, status: "underway", draught_m: null, destination_text: "ORDER" } },
  ];
  const env = {
    now: new Date("2026-08-12T00:00:00Z"), service_speed_kn: 12, routeNm: () => 1533,
    basinFor: () => null, nearPortFor: () => null,
    bunkerPrice: () => ({ usd: 600, basis: "t" }), indexDirection: () => null,
    indexTce: () => ({ tce_usd_day: 16000, basis: "t" }), classHire: () => ({ hire_usd_day: 15000, basis: "t" }),
    warRisk: () => ({ usd: 0, basis: "t" }), portCosts: () => ({ usd: 90000, basis: "t" }),
    riskZone: () => ({ level: null, note: "t" }),
  };
  const r = await runTonnageLane(order as never, fleet as never, env as never);
  const msc = [...r.candidates, ...r.unpriced].find((c) => c.name === "MSC ANDRIANA III");
  assert.equal(msc?.cohort, "edge", "33,871 dwt over the 30,250 stem cap is EDGE — the intake limit is pricing input, not a cohort vote");
  const sps = [...r.candidates, ...r.unpriced].find((c) => c.name === "SEA PEARL S");
  assert.equal(sps?.cohort, "normal");
  if (msc && sps && r.candidates.length >= 2) {
    assert.ok(r.candidates.indexOf(sps) < r.candidates.indexOf(msc), "normal fronts the board");
  }
});
