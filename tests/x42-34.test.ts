/**
 * X42.34 — THE RADIUS-FIRST LANE: S1 discover-by-geography (circle DB read,
 * vessel_find demoted), S2 the widened statics trigger, S3 the band on the
 * sized pool, S4 the deleted 400 cap + vendor AIMD, S5 the real draft gate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureStatics } from "../lib/ais/statics";
import { runTonnageLane } from "../lib/engine/matching/x40-lane";
import type { VesselStatics } from "../lib/ais/provider";

const laneRouteSrc = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8")
  // X43.1: the lane orchestration moved out of the Next route into this
  // engine module so chat executes the same path in-process; the route is
  // now a thin adapter and these pins follow the behaviour, not the door.
  + readFileSync(new URL("../app/api/workers/tonnage-lane/route.ts", import.meta.url), "utf8");

// ---------- the route's control flow (source pins — the inversion is structural) ----------

test("X42.34 S1/S3/S4: the lane is radius-first — circle read, no dwt fan-out, no 400 cap", () => {
  assert.ok(!laneRouteSrc.includes("DWT_SLICE_MT"), "the dwt-slice fan-out is dead");
  assert.ok(!laneRouteSrc.includes("findByParams("), "vessel_find is demoted from discovery");
  assert.ok(!laneRouteSrc.includes("PRO_POSITION_CAP"), "the 400-position cap is DELETED");
  assert.ok(laneRouteSrc.includes("sweptPos"), "the circle read drives the fleet");
  assert.ok(laneRouteSrc.includes("coverage"), "the coverage truth rides the run");
  assert.ok(laneRouteSrc.includes("band filter") || laneRouteSrc.includes("out-of-band dropped"), "S3: the band filters the sized pool");
});

// ---------- S2: the widened statics trigger ----------

type Row = Record<string, unknown>;
function fakeDb(tables: Record<string, Row[]>) {
  const client = {
    from(table: string) {
      const rows = (tables[table] ??= []);
      const filters: [string, string, unknown][] = [];
      const b: Row = {};
      const chain = () => b;
      let limitN: number | null = null;
      for (const m of ["eq", "is", "in", "select"]) {
        b[m] = (a?: unknown, c?: unknown) => { if (m !== "select") filters.push([m, String(a), c]); return chain(); };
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
      b.insert = (p: unknown) => { rows.push(p as never); return chain(); };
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

const staticsOf = (imo: number): VesselStatics => ({
  imo, name: `HULL ${imo}`, dwt: 58000, builtYear: 2012, draughtMaxM: 12.1, grossTonnage: 35000, typeSpecific: "Bulk Carrier",
});

test("X42.34(S2): the trigger widens to ANY missing static — checked hulls never re-pound", async () => {
  const db = fakeDb({
    vessels: [
      { imo: 3001, name: "FULL", dwt: 63000, built_year: 2011, summer_draft_m: 12.5, statics_checked_at: "2026-08-01T00:00:00Z" },
      // the Mundra case: sized but summer_draft_m never filled, never checked
      { imo: 3002, name: "NO-DRAFT", dwt: 63000, built_year: 2011, summer_draft_m: null, statics_checked_at: null },
      // checked before, still missing draft — NOT re-pounded
      { imo: 3003, name: "CHECKED-MISS", dwt: 63000, built_year: 2011, summer_draft_m: null, statics_checked_at: "2026-08-06T00:00:00Z" },
    ],
  });
  const asked: number[] = [];
  const st = await ensureStatics(db.client as never, [3001, 3002, 3003], {
    fetchOne: async (imo) => { asked.push(imo); return staticsOf(imo); },
  });
  assert.deepEqual(asked, [3002], "only the never-checked hull with a missing static pays a call");
  assert.equal(st.already_static, 2, "the full row and the checked-miss are left alone");
  const filled = db.tables.vessels.find((r) => r.imo === 3002)!;
  assert.equal(filled.summer_draft_m, 12.1, "the draft fills — the port gate can finally run");
  assert.ok(filled.statics_checked_at != null, "the check is stamped");
});

// ---------- S5: the real draft gate ----------

const mkEnv = (portMaxDraftFor?: (code: string) => number | null) => ({
  now: new Date("2026-08-01T00:00:00Z"),
  service_speed_kn: 12,
  routeNm: () => 5405,
  basinFor: () => null,
  bunkerPrice: () => ({ usd: 600, basis: "test" }),
  indexDirection: () => null,
  indexTce: () => ({ tce_usd_day: 20000, basis: "test" }),
  classHire: () => ({ hire_usd_day: 16000, basis: "test" }),
  warRisk: () => ({ usd: 0, basis: "test" }),
  portCosts: () => ({ usd: 100000, basis: "test" }),
  riskZone: () => ({ level: null, note: "test" }),
  portMaxDraftFor,
});

const ORDER = { qty_mt: 61000, load_port: "BRSSZ", disch_port: "NLRTM", laycan_from: "2026-08-04", laycan_to: "2026-09-01", stowage_factor: 0.70 };

test("X42.34(S5): summer draft over the port's curated max is a definitive NO, arithmetic shown", async () => {
  const fleet = [
    { imo: 9000031, name: "TOO-DEEP", dwt: 63800, built_year: 2012, confidence: 0.8, draft_m: 14.0, open_port_code: "BRSSZ",
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 7.9, destination_text: "" } },
    { imo: 9000032, name: "FITS", dwt: 63800, built_year: 2012, confidence: 0.8, draft_m: 12.0, open_port_code: "BRSSZ",
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 7.9, destination_text: "" } },
  ];
  const env = mkEnv((code) => (code === "BRSSZ" ? 13.0 : code === "NLRTM" ? 21.0 : null));
  const r = await runTonnageLane(ORDER as never, fleet as never, env as never);
  const gone = r.unresolved.find((u) => u.name === "TOO-DEEP");
  assert.ok(gone, "the deep hull is out");
  assert.ok(gone.reason.includes("14 m > BRSSZ max 13"), `the arithmetic is shown: ${gone.reason}`);
  assert.ok(gone.reason.includes("draft_gate") || gone.reason.includes("X42.34-S5"));
  const kept = [...r.candidates, ...r.unpriced].find((c) => c.name === "FITS");
  assert.ok(kept, "the fitting hull is listed");
  assert.ok(kept.flags.some((f) => f.includes("draft gate passed")), "the check is named on the passing row");
});

test("X42.34(S5): an uncurated port never silently passes — the gap is flagged on the row", async () => {
  const fleet = [
    { imo: 9000033, name: "UNCURATED-PORT", dwt: 63800, built_year: 2012, confidence: 0.8, draft_m: 12.0, open_port_code: "BRSSZ",
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 7.9, destination_text: "" } },
  ];
  const env = mkEnv(() => null); // no curated maxima anywhere
  const r = await runTonnageLane(ORDER as never, fleet as never, env as never);
  const row = [...r.candidates, ...r.unpriced].find((c) => c.name === "UNCURATED-PORT");
  assert.ok(row, "she is listed — the gate does not drop on missing data");
  assert.ok(row.flags.some((f) => f.includes("no curated max_draft_m")), "the unverifiable check is named");
});

test("X42.34 S1: the circle read is SQL-filtered and PAGED — a row cap is not a thin market", () => {
  // Measured live 2026-08-09: 2,438 hulls sat inside the Orlivka circle and
  // the lane saw TWO. It asked for .limit(5000) with no ordering and no
  // geographic predicate; PostgREST capped the response at 1,000, so it got
  // an arbitrary sample of ~16,000 recent positions — and with ~7 positions
  // per hull that covered a couple hundred hulls. Every board came back
  // empty and the run reported a thin market rather than a truncated read.
  assert.ok(!/\.from\("vessel_positions"\)[\s\S]{0,400}\.limit\(5000\)/.test(laneRouteSrc),
    "the unpaged 5,000-row circle read is gone");
  assert.ok(laneRouteSrc.includes("circleToBox(circleCenter.lat"), "the box is the SQL predicate");
  assert.ok(/\.gte\("lat", box\.latMin\)\.lte\("lat", box\.latMax\)/.test(laneRouteSrc), "lat bounds filter in SQL");
  assert.ok(/\.gte\("lon", box\.lonMin\)\.lte\("lon", box\.lonMax\)/.test(laneRouteSrc), "lon bounds too");
  assert.ok(/\.range\(from, from \+ PAGE - 1\)/.test(laneRouteSrc), "and the read PAGES past the response cap");
  assert.ok(laneRouteSrc.includes("greatCircleNm([circleCenter.lat"), "the exact circle test still runs per row — the box is only a superset");
  assert.ok(laneRouteSrc.includes("circle read:"), "the run reports how many positions it actually read");
  assert.ok(laneRouteSrc.includes("never presented as the whole circle"), "a genuinely enormous box says the picture is partial");
});
