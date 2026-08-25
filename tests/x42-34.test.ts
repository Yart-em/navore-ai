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

test("X44.2 (supersedes X42.34-S5): the draft gate tests INTAKE, not summer marks", async () => {
  // The old rule dropped any hull whose summer draft exceeded the port
  // maximum — "she cannot load here". False: she loads BELOW her marks and
  // lifts less. On the live Orlivka order that excluded OPTIMAX I (7,846 dwt
  // on 7.8 m marks) from a 7 m river cargo she can carry 6,300 mt on.
  //
  // ORDER's stem is 61,000 mt. Both hulls sit INSIDE the band (so the band
  // is not what decides them) and BOTH have marks deeper than BRSSZ's 13 m:
  //   TOO-DEEP 63,800 dwt / 14.0 m → 13/14  → 59,243 at draft − 1,300 = 57,943  SHORT
  //   CAN-LIFT 66,000 dwt / 13.5 m → 13/13.5 → 63,556 at draft − 1,800 = 61,756  AMPLE
  // Under the old rule both were dropped for having deep marks. Only one
  // should be.
  const fleet = [
    { imo: 9000031, name: "TOO-DEEP", dwt: 63800, built_year: 2012, confidence: 0.8, draft_m: 14.0, open_port_code: "BRSSZ",
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 7.9, destination_text: "" } },
    { imo: 9000034, name: "CAN-LIFT", dwt: 66000, built_year: 2012, confidence: 0.8, draft_m: 13.5, open_port_code: "BRSSZ",
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 7.9, destination_text: "" } },
    { imo: 9000032, name: "FITS", dwt: 63800, built_year: 2012, confidence: 0.8, draft_m: 12.0, open_port_code: "BRSSZ",
      position: { lat: -23.0, lon: -44.0, status: "underway", draught_m: 7.9, destination_text: "" } },
  ];
  const env = mkEnv((code) => (code === "BRSSZ" ? 13.0 : code === "NLRTM" ? 21.0 : null));
  const r = await runTonnageLane(ORDER as never, fleet as never, env as never);

  // dropped for the RIGHT reason: short on intake, not "marks too deep"
  const gone = r.unresolved.find((u) => u.name === "TOO-DEEP");
  assert.ok(gone, "a hull that cannot lift the parcel at the allowed draft is out");
  assert.ok(/SHORT of the/.test(gone.reason), `the reason is intake, not marks: ${gone.reason}`);
  assert.ok(/she can enter, she cannot carry the parcel/.test(gone.reason), "and it says exactly that");

  // deeper marks than the port, but she still lifts the stem → KEPT
  const deepButAble = [...r.candidates, ...r.unpriced].find((c) => c.name === "CAN-LIFT");
  assert.ok(deepButAble, "deeper marks are NOT a disqualification when the intake clears (X44.2)");
  assert.ok(deepButAble.flags.some((f) => /PERFORMS at reduced intake/.test(f)), "the row says she loads shallower and still performs");

  const kept = [...r.candidates, ...r.unpriced].find((c) => c.name === "FITS");
  assert.ok(kept, "the comfortably-fitting hull is listed");
  assert.ok(kept.flags.some((f) => f.includes("draft gate: economics only")), "the check names what it tested — intake priced onto the row, nobody excluded for marks (X44.2 rev)");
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

test("X42.34 S1 / X44.5: the circle read is SQL-filtered, DEDUPED, and PAGED past the SERVER cap", () => {
  // Six instances of the row cap now, each one level deeper: the unpaged
  // read, the PostgREST page cap, the RPC transport cap — and finally
  // Supabase's server-side max_rows, which clamps EVERY response including
  // .range(0, 19999) to 1,000 rows. The board was built from 918 of 11,028
  // fresh hulls, and that is exactly where the coasters went. Range OFFSETS
  // work, so the read pages in 1,000-row windows until a short page.
  assert.ok(!/\.from\("vessel_positions"\)[\s\S]{0,400}\.limit\(5000\)/.test(laneRouteSrc), "the unpaged 5,000-row read is gone");
  assert.ok(laneRouteSrc.includes('db.rpc("circle_positions"'), "the RPC does the dedup in SQL");
  // X46.1(g): the 20,000 loop bound was itself a cap that reported "exactly
  // 20,000 hulls" twice — the bound is now a named constant past any plausible
  // sea, and hitting it is a LOUD truncation, never a quiet fact
  assert.ok(laneRouteSrc.includes("CIRCLE_READ_HARD_CAP = 100_000"), "the bound moved past any plausible circle and is named");
  assert.ok(!laneRouteSrc.includes("from < 20_000"), "the silent 20k ceiling is gone");
  assert.ok(/\.range\(from, from \+ 999\)/.test(laneRouteSrc), "range offsets step past the server cap");
  assert.ok(/if \(page\.length < 1_000\) break;/.test(laneRouteSrc), "a short page ends the walk — never a fixed count");
  // X49.2: the box is still the SQL predicate — one per CAPTURE circle now
  // (the basin union when the order carries the isochrone, the one legacy
  // radial box otherwise); the exact membership test is the per-row union
  assert.ok(laneRouteSrc.includes("captureBoxes = captureCircles.map((c) => circleToBox("), "the box is still the SQL predicate — one per capture circle (X49.2)");
  // X50.1: the box SCAN runs over cold circles only — a warm basin's
  // standing board rides instead of a re-scan; the merge stays one path
  assert.ok(laneRouteSrc.includes("for (const { box } of coldCircles)"), "X50.1: the box scan runs over COLD circles only — warm basins ride the standing board");
  assert.ok(laneRouteSrc.includes("boardCaptureRows(board, captureCircles)"), "X50.1: the warm board's rows join the SAME merge (the capture-union test and latest-per-hull) — the golden-recall discipline is structural");
  assert.ok(laneRouteSrc.includes("inCaptureSet(captureCircles,"), "the exact circle test still runs per row — the capture union (X49.2)");
  assert.ok(laneRouteSrc.includes("greatCircleNm([circleCenter.lat"), "the load-port-relative measures (fold, anchors) stay POL-centred");

  const mig = readFileSync(new URL("../supabase/migrations/0099_circle_positions.sql", import.meta.url), "utf8");
  assert.ok(mig.includes("distinct on (vp.imo)"), "the dedup is in Postgres");
  assert.ok(/order by vp\.imo, vp\.observed_at desc/.test(mig), "…and it keeps the LATEST fix, not an arbitrary one");
});
test("X44.5(a): discovery is the VENDOR'S — the run opens with a fresh inline sweep, the DB resolves", () => {
  // Artem, catching the superseded algo still running: "the first step is
  // Datalastic surfaces all the vessels inside the area; we resolve these
  // vessels against our database; if the database does not resolve some, we
  // go for Datalastic and enrich." The old X42.34-S1 flow read stored
  // positions and dispatched the fresh sweep for LATER — a board composed
  // from yesterday's sea.
  const inlineSweep = laneRouteSrc.indexOf("runCommissionedSweep(db, provider");
  const circleRead = laneRouteSrc.indexOf('db.rpc("circle_positions"');
  const statics = laneRouteSrc.indexOf("ensureStatics(db, need");
  assert.ok(inlineSweep > 0, "the inline fresh sweep exists");
  assert.ok(circleRead > inlineSweep, "step 1 vendor discovery BEFORE step 2 DB resolution");
  assert.ok(statics > circleRead, "step 3 (enrich the unresolved via Datalastic) comes after resolution");
  assert.ok(laneRouteSrc.includes("kind: \"lane-inline\", maxTiles: LANE_INLINE_TILES"),
    "the inline slice is capped — the 300 s must also fit resolution and pricing");
  assert.ok(laneRouteSrc.includes("the vendor discovers, the database resolves"),
    "the run states the doctrine on itself");
  assert.ok(laneRouteSrc.includes("S1 fresh discovery FAILED"),
    "a degraded open (vendor down) is NAMED, never a silent fall-back to stored data");
  assert.ok(!laneRouteSrc.includes("DB-first"), "the superseded doctrine's words are gone from the lane");
});

test("the lane runs in PHASES — each a separate invocation with its own 300 s (the SOW's background-continuation rule)", () => {
  // Artem: "we already put into the SOW that each step is a separate call
  // with a separate 300-sec limit." The monolith ran discovery, enrichment
  // and pricing in ONE invocation, died at the ceiling twice, and wrote
  // nothing — a board that never appears is indistinguishable from an empty
  // market. Now: start (intent + fresh discovery) → enrich (sliced statics)
  // → price (compose + persist). X55.4: the phases no longer SELF-DISPATCH —
  // the resolution loop drives them, and every non-terminal answer carries
  // the `next` call spec.
  assert.ok(/phase\?: "start" \| "enrich" \| "price";/.test(laneRouteSrc), "the phase contract exists");
  assert.ok(/if \(phase === "start"\) \{\s*\n\s*const windowStart/.test(laneRouteSrc),
    "the intent is claimed at START only — the follow-on phases are the same run continuing, not new claims");
  assert.ok(!laneRouteSrc.includes("dispatchPhase("), "X55.4: the self-dispatch relay is retired — no phase fires its successor");
  assert.ok(laneRouteSrc.includes('next: { phase: "enrich", depth: 0, lane_slice: 0 }'),
    "start RETURNS the drive-forward call spec — the loop drives (X55.4)");
  assert.ok(/deferredCount > 0 && depth < 8 \? "enrich" : "price"/.test(laneRouteSrc),
    "enrich SLICES until nothing is deferred — every slice its own invocation, the decision returned to the caller");
  assert.ok(laneRouteSrc.includes("const deferredCount = staticsDeferred + proPollDeferred + routePrefetchDeferred + relightDeferred;"),
    "the next-phase decision reads the STRUCTURED counts (statics + the golden-QA loop 2 cohort pro-poll + the loop 3 route prefetch + the loop-3-final dark-hull relight), never parsed back out of a prose note");
  assert.ok(/status: 202, body: \{\s*\n\s*status: "in_progress"/.test(laneRouteSrc),
    "a non-final phase answers 202 in_progress — never a fabricated board, never a silent death");
  assert.ok(laneRouteSrc.includes('phase: z.enum(["start", "enrich", "price"]).optional()'),
    "the route accepts the phase");
});

test("the seat NEVER reads a started run as an empty market", () => {
  // phases rev 2: run_matching returns the CURRENT persisted board alongside
  // the dispatch — the seat judges real rows; when NO board exists yet the
  // gap says judge nothing, park, re-read (the original mistake, still named).
  const regSrc = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
  assert.ok(regSrc.includes("NO board persisted yet"), "a missing board is a named state");
  assert.ok(regSrc.includes("judge nothing; park on waiting and re-read"),
    "the gap tells the seat exactly the mistake not to make");
});

test("the circle RPC pages by range windows — a single .range() was STILL server-capped at 1,000", () => {
  assert.ok(/\.range\(from, from \+ 999\)/.test(laneRouteSrc),
    "windowed ranges — the only form that steps past Supabase max_rows");
  assert.ok(!/\.range\(0, 19_999\)/.test(laneRouteSrc),
    "the single big range is gone — it silently received exactly 1,000 rows");
});

test("sweep honesty (Artem's '42 vessels?' catch): failed tiles are NOT coverage, poles clamp, land drops", async () => {
  const sweepSrc = readFileSync(new URL("../lib/ais/sweep.ts", import.meta.url), "utf8");
  // 1. a 429/400-failed tile stays OUT of swept and OUT of the cursor — eight
  //    consecutive 200-tile slices once advanced coverage 5%→12% buying nothing
  assert.ok(sweepSrc.includes("failed_anchors"), "failures are tracked structurally");
  assert.ok(/base\.swept = slice\.filter\(\(a\) => !failed\.has\(a\.key\)\)/.test(sweepSrc),
    "swept excludes vendor failures — a failed call is not an empty sea");
  assert.ok(/base\.remaining = Math\.max\(0, remaining\.length - slice\.length\) \+ failed\.size;/.test(sweepSrc),
    "failed tiles count as REMAINING, so the chain re-buys them");
  // 2. the pole clamp — order 3's circle generated lat -135 and every call 400'd
  assert.ok(/latMin: Math\.max\(-89\.5, row\.lat - latSpan\)/.test(sweepSrc), "tiles never leave the earth");
  // 3. land-drop through the routing raster
  assert.ok(/\.filter\(\(a\) => tileTouchesWater\(a\.lat, a\.lon\)\)/.test(sweepSrc),
    "an all-land tile never spends a vendor call");
  const { tileTouchesWater } = await import("../lib/engine/routing");
  assert.equal(tileTouchesWater(48.1, 11.6), false, "Munich is not a sweep target");
  assert.equal(tileTouchesWater(44.17, 28.65), true, "the Constanta anchorage is");
  assert.equal(tileTouchesWater(45.3, 28.48), true, "Orlivka (carved Danube) is");
});

test("sweep slices are TIME-budgeted — a tile cap is not a time cap (the dense-tile 504s)", async () => {
  const sweepSrc = readFileSync(new URL("../lib/ais/sweep.ts", import.meta.url), "utf8");
  assert.ok(sweepSrc.includes("deferred_anchors"), "unstarted anchors are deferred, structurally");
  assert.ok(/if \(Date\.now\(\) >= deadline\) \{ stats\.deferred_anchors\.push\(anchor\.key\); return; \}/.test(sweepSrc),
    "past the deadline no new anchor starts");
  assert.ok(/const failed = new Set\(\[\.\.\.stats\.failed_anchors, \.\.\.stats\.deferred_anchors\]\)/.test(sweepSrc),
    "deferred tiles are NOT coverage — the chain re-buys them");
  const runSrc2 = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");
  assert.ok(runSrc2.includes("budgetMs: 90_000"), "the lane's inline slice holds 90 s (X50.1 adds the warm-basin consult to the same call — the budget stands)");
  const workerSrc = readFileSync(new URL("../app/api/workers/ais-sweep/route.ts", import.meta.url), "utf8");
  assert.ok(workerSrc.includes("budgetMs: 240_000"), "the worker's slices hold 240 s of their own 300");
});
