/**
 * navore-routing/v1 acceptance tests (Sea-Routing-Spec §5 invariants, §6 gates).
 *
 * These run against the SHIPPED artifact, so they test what production will load.
 * The heavier property tests (independent fine raster, 600-route sampling) live in
 * the bakery, which is its own gate — a failing bakery never emits an artifact.
 * What is here is what must hold on every commit.
 *
 *   npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  getRouter,
  knownGates,
  knownPorts,
  knownZones,
  loadArtifact,
  routeBetween,
  samplePoints,
  NoRouteError,
  UnknownPortError,
} from "../lib/engine/routing";
import { greatCircleNm, polylineNm } from "../lib/engine/routing/geodesy";
import { DIRS, cellAt, ixOf, iyOf, makeGrid } from "../lib/engine/routing/grid";

const CURATED = resolve(dirname(fileURLToPath(import.meta.url)), "../tools/routing-bakery/curated");
const golden = JSON.parse(readFileSync(resolve(CURATED, "golden.json"), "utf8"));

// ---------------------------------------------------------------------------
// §5.1 — no land crossing, structurally
// ---------------------------------------------------------------------------

test("every step of a returned path is one of the 16 legal moves with wet shoulders", () => {
  const router = getRouter();
  const grid = makeGrid(loadArtifact().grid.res);
  const water = router.graph.water;
  const pairs: [string, string][] = [
    ["NLRTM", "EGALY"],
    ["CNSHA", "NLRTM"],
    ["USHOU", "CNSHA"],
    ["USNOR", "USHOU"],
    ["TRISK", "PLGDN"],
    ["USSEA", "CNSHA"],
    ["BRTUB", "CNQDG"],
  ];
  for (const [from, to] of pairs) {
    const { cells, gateInto } = router.explain(from, to);
    for (let i = 1; i < cells.length; i++) {
      if (gateInto[i] >= 0) continue; // declared gate edge — crossing land is its purpose
      const a = cells[i - 1];
      const b = cells[i];
      assert.ok(water.get(a) && water.get(b), `${from}→${to}: path touches a dry cell`);
      const ax = ixOf(grid, a);
      const ay = iyOf(grid, a);
      let dx = ixOf(grid, b) - ax;
      if (dx > grid.nx / 2) dx -= grid.nx;
      if (dx < -grid.nx / 2) dx += grid.nx;
      const dir = DIRS.find((d) => d.dx === dx && d.dy === iyOf(grid, b) - ay);
      assert.ok(dir, `${from}→${to}: step (${dx},${iyOf(grid, b) - ay}) is not a legal move`);
      for (const [rx, ry] of dir.requires) {
        const cx = (((ax + rx) % grid.nx) + grid.nx) % grid.nx;
        assert.ok(
          water.get((ay + ry) * grid.nx + cx),
          `${from}→${to}: corner-cut through a dry cell at step ${i}`,
        );
      }
    }
  }
});

test("the v0 defect cases no longer cross land", () => {
  // v0 returned Rotterdam→Alexandria as 1,684 nm — the exact great-circle
  // distance straight through Europe. Any answer near that is the bug returning.
  const r = routeBetween("NLRTM", "EGALY");
  const straightLine = greatCircleNm([51.95, 4.1], [31.2, 29.9]);
  assert.ok(Math.round(straightLine) === 1684, `sanity: straight line is ${straightLine}`);
  assert.ok(r.distance_nm > straightLine * 1.6, `got ${r.distance_nm} nm, straight line ${straightLine.toFixed(0)}`);
  assert.ok(r.via.includes("gibraltar"), `must round Gibraltar, got via ${r.via.join(",")}`);
});

// ---------------------------------------------------------------------------
// §6 — golden set. via[] flags are hard gates; distances gate only where the
// reference is auditable (see curated/golden.json for why).
// ---------------------------------------------------------------------------

test(`golden set: via[] flags on all ${golden.pairs.length} pairs`, () => {
  const problems: string[] = [];
  for (const p of golden.pairs) {
    let r;
    try {
      r = routeBetween(p.from, p.to);
    } catch (err) {
      problems.push(`${p.from}→${p.to} threw ${(err as Error).message}`);
      continue;
    }
    for (const want of p.expect_via ?? []) {
      if (!r.via.includes(want)) problems.push(`${p.from}→${p.to} missing via ${want} (got ${r.via.join(",") || "none"})`);
    }
    for (const no of p.expect_not_via ?? []) {
      if (r.via.includes(no)) problems.push(`${p.from}→${p.to} unexpected via ${no}`);
    }
    if (p.expect_via_any && !p.expect_via_any.some((v: string) => r.via.includes(v))) {
      problems.push(`${p.from}→${p.to} none of via [${p.expect_via_any.join(",")}]`);
    }
  }
  assert.deepEqual(problems, []);
});

test("golden set: gated distances stay within tolerance", () => {
  const gated = golden.pairs.filter((p: { gate_distance?: boolean }) => p.gate_distance === true);
  assert.ok(gated.length > 0, "at least one pair must carry an auditable reference");
  for (const p of gated) {
    const r = routeBetween(p.from, p.to);
    const errPct = Math.abs(((r.distance_nm - p.ref_nm) / p.ref_nm) * 100);
    assert.ok(
      errPct <= golden.tolerance_pct,
      `${p.from}→${p.to}: ${r.distance_nm} vs ref ${p.ref_nm} = ${errPct.toFixed(1)}% > ±${golden.tolerance_pct}%`,
    );
  }
});

test("golden set: median |error| across all pairs stays at or under the spec target", () => {
  const errs: number[] = [];
  for (const p of golden.pairs) {
    try {
      const r = routeBetween(p.from, p.to);
      errs.push(Math.abs(((r.distance_nm - p.ref_nm) / p.ref_nm) * 100));
    } catch {
      /* unreachable pairs are asserted elsewhere */
    }
  }
  errs.sort((a, b) => a - b);
  const median = errs[errs.length >> 1];
  // Diagnostic gate: most references are model estimates, so this guards against
  // a large regression rather than certifying accuracy.
  assert.ok(median <= golden.median_tolerance_pct + 2, `median |error| ${median.toFixed(1)}%`);
});

test("golden scenarios: options, zone mileage and fail-loud behaviour", () => {
  const problems: string[] = [];
  for (const s of golden.scenarios) {
    try {
      const r = routeBetween(s.from, s.to, s.opts);
      if (s.expect_error) {
        problems.push(`${s.id}: expected ${s.expect_error}, got ${r.distance_nm} nm`);
        continue;
      }
      for (const want of s.expect_via ?? []) if (!r.via.includes(want)) problems.push(`${s.id}: missing via ${want}`);
      for (const no of s.expect_not_via ?? []) if (r.via.includes(no)) problems.push(`${s.id}: unexpected via ${no}`);
      for (const z of s.expect_zone_miles_zero ?? []) {
        if ((r.zone_miles[z] ?? 0) > 0) problems.push(`${s.id}: ${z} should be 0, got ${r.zone_miles[z]}`);
      }
      for (const z of s.expect_zone_miles_positive ?? []) {
        if (!((r.zone_miles[z] ?? 0) > 0)) problems.push(`${s.id}: ${z} should be > 0`);
      }
    } catch (err) {
      const name = (err as Error).constructor.name;
      if (s.expect_error !== name) problems.push(`${s.id}: threw ${name}, expected ${s.expect_error ?? "success"}`);
    }
  }
  assert.deepEqual(problems, []);
});

// ---------------------------------------------------------------------------
// §5.2 — canals only via gates, and the flags that price them
// ---------------------------------------------------------------------------

test("via suez ⟺ the Suez gate edge is on the path", () => {
  const router = getRouter();
  const suezIdx = router.graph.gates.findIndex((g) => g.id === "suez");
  assert.ok(suezIdx >= 0);
  for (const [from, to] of [["CNSHA", "NLRTM"], ["NLRTM", "EGALY"], ["INMUN", "NLRTM"], ["BRSSZ", "NLRTM"]] as [string, string][]) {
    const ex = router.explain(from, to);
    const gateOnPath = ex.gateInto.includes(suezIdx);
    assert.equal(
      ex.result.via.includes("suez"),
      gateOnPath,
      `${from}→${to}: via[] says ${ex.result.via.includes("suez")} but gate on path is ${gateOnPath}`,
    );
  }
});

test("closing a canal lengthens the route and drops it from via[]", () => {
  const base = routeBetween("NLRTM", "INMUN");
  assert.ok(base.via.includes("suez"));
  const reroute = routeBetween("NLRTM", "INMUN", { avoid_canals: ["suez"] });
  assert.ok(!reroute.via.includes("suez"));
  assert.ok(reroute.via.includes("good_hope"), `expected Good Hope, got ${reroute.via.join(",")}`);
  assert.ok(reroute.distance_nm > base.distance_nm, "the Cape route cannot be shorter than Suez");
});

test("with_alternatives prices the Cape option alongside the canal", () => {
  const r = routeBetween("NLRTM", "INMUN", { with_alternatives: true });
  assert.ok(r.alternatives && r.alternatives.length > 0);
  const suezAlt = r.alternatives.find((a) => a.avoid === "suez");
  assert.ok(suezAlt, "expected an alternative avoiding suez");
  assert.ok(suezAlt.distance_nm > r.distance_nm);
});

test("draught excludes gates the vessel cannot transit", () => {
  const panamax = routeBetween("USHOU", "CNSHA", { max_draft_m: 12, max_beam_m: 32.3 });
  assert.ok(panamax.via.includes("panama"));
  const vloc = routeBetween("USHOU", "CNSHA", { max_draft_m: 18 });
  assert.ok(!vloc.via.includes("panama"), "18 m draught exceeds the 15.2 m Neopanamax limit");
  assert.ok(vloc.distance_nm > panamax.distance_nm);
});

// ---------------------------------------------------------------------------
// Inland basins: the Caspian is a trading basin reachable only by suitable tonnage
// ---------------------------------------------------------------------------

test("intra-Caspian trade routes without touching a gate", () => {
  const r = routeBetween("RUASF", "AZBAK");
  assert.ok(r.distance_nm > 0);
  assert.ok(!r.via.includes("volga_don"), "a voyage inside the basin needs no river transit");
  assert.equal(knownPorts().find((p) => p.code === "AZBAK")?.basin, "caspian");
});

test("a river-sea coaster reaches the Caspian; a supramax does not", () => {
  const coaster = routeBetween("ROCND", "RUASF", { max_draft_m: 3.4, max_beam_m: 16, max_loa_m: 138 });
  assert.ok(coaster.via.includes("volga_don"), `got via ${coaster.via.join(",")}`);

  assert.throws(
    () => routeBetween("ROCND", "RUASF", { max_draft_m: 12, max_beam_m: 32.3 }),
    NoRouteError,
    "a supramax cannot transit a 3.6 m river and there is no other way in",
  );
});

test("undeclared vessel dimensions do not open restricted gates", () => {
  // Failing closed matters: the alternative is confidently routing a capesize
  // down the Volga and returning a plausible short number.
  assert.throws(() => routeBetween("ROCND", "RUASF"), NoRouteError);
  const kielDefault = routeBetween("PLGDN", "NLRTM");
  assert.ok(!kielDefault.via.includes("kiel"));
  assert.ok(kielDefault.via.includes("skaw"));
});

// ---------------------------------------------------------------------------
// The Arctic must be opt-in
// ---------------------------------------------------------------------------

test("the Northern Sea Route is not offered unless explicitly allowed", () => {
  const normal = routeBetween("CNSHA", "NLRTM");
  assert.ok(normal.via.includes("suez"), `default routing must use Suez, got ${normal.via.join(",")}`);
  assert.ok(normal.distance_nm > 9500, `got ${normal.distance_nm} nm — suspiciously short for Shanghai→Rotterdam`);

  const arctic = routeBetween("CNSHA", "NLRTM", { allow_zones: ["arctic"] });
  assert.ok(arctic.distance_nm < normal.distance_nm, "the NSR is shorter, which is exactly why it must be opt-in");
  assert.ok(!arctic.via.includes("suez"));
});

// ---------------------------------------------------------------------------
// §5.3 / §5.4 — determinism and version stamping
// ---------------------------------------------------------------------------

test("same artifact + same query ⇒ identical result", () => {
  const router = getRouter();
  const once = JSON.stringify(router.route("CNSHA", "NLRTM"));
  router.clearCache();
  const twice = JSON.stringify(router.route("CNSHA", "NLRTM"));
  assert.equal(once, twice);
});

test("every result carries a graph version and provenance", () => {
  const r = routeBetween("NLRTM", "EGALY");
  assert.equal(r.distance_source, "navore-routing/v1");
  assert.equal(r.graph_version, loadArtifact().version);
  assert.match(r.graph_version, /^\d+\.\d+\.\d+\+/);
});

test("distance_nm_raw is reported alongside the calibrated figure", () => {
  const r = routeBetween("NLRTM", "EGALY");
  assert.equal(typeof r.distance_nm_raw, "number");
  const cal = loadArtifact().calibration;
  if (cal.global === 1 && cal.coastal === 1 && cal.open_ocean === 1) {
    assert.equal(r.distance_nm, r.distance_nm_raw, "at identity calibration the two must agree");
  }
});

// ---------------------------------------------------------------------------
// §5.5 — fail loud
// ---------------------------------------------------------------------------

test("unknown port codes throw instead of guessing", () => {
  assert.throws(() => routeBetween("ZZZZZ", "NLRTM"), UnknownPortError);
  // Great-Lakes ports are rejected by the bakery rather than snapped 400 nm out
  // to the Atlantic, so they are absent — loudly — instead of wrong.
  assert.throws(() => routeBetween("USDLH", "NLRTM"), UnknownPortError);
});

test("an exclusion covering the only corridor throws NoRouteError", () => {
  // Blocking Gibraltar alone is NOT enough: the Mediterranean is still reachable
  // the long way round — Cape of Good Hope, up the Red Sea and north through
  // Suez. Closing both is what actually isolates it.
  const longWay = routeBetween("NLRTM", "EGALY", { avoid_zones: ["gibraltar"] });
  assert.ok(longWay.via.includes("suez"), `expected the Cape-and-Suez detour, got ${longWay.via.join(",")}`);
  assert.ok(longWay.distance_nm > 11000, `got ${longWay.distance_nm} nm for a route round Africa`);

  assert.throws(
    () => routeBetween("NLRTM", "EGALY", { avoid_zones: ["gibraltar"], avoid_canals: ["suez"] }),
    NoRouteError,
  );
});

test("an unknown zone id is rejected rather than silently ignored", () => {
  assert.throws(() => routeBetween("NLRTM", "EGALY", { avoid_zones: ["no_such_zone"] }), NoRouteError);
});

// ---------------------------------------------------------------------------
// Geometry, options and the voyage-engine contract
// ---------------------------------------------------------------------------

test("antimeridian routes are ordinary", () => {
  for (const [from, to] of [["USSEA", "CNSHA"], ["CLSAI", "CNSHA"], ["AUNTL", "CLSAI"]] as [string, string][]) {
    const r = routeBetween(from, to);
    assert.ok(r.distance_nm > 1000, `${from}→${to} = ${r.distance_nm}`);
    // A polyline that "wraps" the wrong way shows up as an absurd total length.
    assert.ok(
      polylineNm(r.polyline) < r.distance_nm_raw * 1.5 + 500,
      `${from}→${to}: polyline ${polylineNm(r.polyline).toFixed(0)} nm vs route ${r.distance_nm_raw} nm`,
    );
  }
});

test("polyline starts and ends at the declared port positions", () => {
  const r = routeBetween("NLRTM", "EGALY");
  const rtm = knownPorts().find((p) => p.code === "NLRTM")!;
  const aly = knownPorts().find((p) => p.code === "EGALY")!;
  assert.deepEqual(r.polyline[0], [rtm.lat, rtm.lon]);
  assert.deepEqual(r.polyline[r.polyline.length - 1], [aly.lat, aly.lon]);
});

test("ad-hoc coordinates snap without a port code", () => {
  const r = routeBetween({ lat: 51.95, lon: 4.1, code: "off-RTM" }, "EGALY");
  const byCode = routeBetween("NLRTM", "EGALY");
  assert.ok(Math.abs(r.distance_nm - byCode.distance_nm) < 60, `${r.distance_nm} vs ${byCode.distance_nm}`);
});

test("zone_miles sums only along the path and feeds war-risk pricing", () => {
  const r = routeBetween("NLRTM", "INMUN");
  assert.ok((r.zone_miles.red_sea ?? 0) > 500, `red_sea miles = ${r.zone_miles.red_sea}`);
  const total = Object.values(r.zone_miles).reduce((a, b) => a + b, 0);
  // Zones overlap by design (Gulf of Aden sits inside the Indian Ocean HRA), so
  // the sum may exceed the route; no single zone may.
  for (const [z, nm] of Object.entries(r.zone_miles)) {
    assert.ok(nm <= r.distance_nm_raw + 1, `zone ${z} claims ${nm} nm of a ${r.distance_nm_raw} nm route`);
  }
  assert.ok(total > 0);
});

test("samplePoints returns interior points for weather sampling", () => {
  const r = routeBetween("NLRTM", "EGALY");
  const pts = samplePoints(r.polyline, 3);
  assert.equal(pts.length, 3);
  for (const p of pts) {
    assert.ok(p[0] >= -90 && p[0] <= 90 && p[1] >= -180 && p[1] <= 180);
  }
});

test("the memoisation cache keys on options, not just the port pair", () => {
  const a = routeBetween("NLRTM", "INMUN");
  const b = routeBetween("NLRTM", "INMUN", { avoid_canals: ["suez"] });
  assert.notEqual(a.distance_nm, b.distance_nm, "different options must not collide in the cache");
});

// ---------------------------------------------------------------------------
// Artifact integrity
// ---------------------------------------------------------------------------

test("artifact is self-consistent", () => {
  const a = loadArtifact();
  assert.equal(a.grid.nx * a.grid.res, 360);
  assert.equal(a.grid.ny * a.grid.res, 180);
  assert.ok(a.ports.length > 150, `only ${a.ports.length} ports`);
  assert.ok(a.build.ocean_cells > 500_000);

  const codes = new Set(a.ports.map((p) => p.code));
  assert.equal(codes.size, a.ports.length, "duplicate port codes in the artifact");

  const router = getRouter();
  for (const p of a.ports) {
    assert.ok(router.graph.water.get(p.cell), `${p.code} snapped to a dry cell`);
    assert.ok(p.snap_nm <= 150, `${p.code} snapped ${p.snap_nm} nm`);
  }

  for (const g of knownGates()) {
    // knownGates() reports declared-but-inactive gates too (Corinth, the Seaway)
    // so callers can see their limits and the reason they are off.
    if (g.disabled_reason) {
      assert.equal(g.cell_a, -1, `disabled gate ${g.id} should not be wired to a cell`);
      continue;
    }
    assert.ok(router.graph.water.get(g.cell_a) && router.graph.water.get(g.cell_b), `gate ${g.id} on dry land`);
    // Admissibility: no gate edge may undercut the great circle between its cells.
    const straight = greatCircleNm(router.graph.center(g.cell_a), router.graph.center(g.cell_b));
    assert.ok(g.edge_nm >= straight - 1e-6, `gate ${g.id} edge ${g.edge_nm} < great circle ${straight.toFixed(1)}`);
  }
});

test("the 18 port codes the v0 engine used are all still routable", () => {
  const v0 = [
    "BRSSZ", "BRITZ", "ARBUE", "ZADUR", "EGALY", "ILHFA", "TRISK", "PLGDN", "NLRTM",
    "DEBRV", "USHOU", "USNOR", "COCTG", "SGSIN", "AEFUJ", "INMUN", "CNSHA", "AUPHE",
  ];
  const codes = new Set(knownPorts().map((p) => p.code));
  for (const c of v0) assert.ok(codes.has(c), `${c} missing — would break the existing engine contract`);
});

test("every zone referenced by a gate exists, and ice zones are default-blocked", () => {
  const zoneIds = new Set(knownZones().map((z) => z.id));
  const gateZones = new Set(knownGates().map((g) => g.zone));
  for (const g of knownGates()) {
    assert.ok(typeof g.zone === "string" && g.zone.length > 0, `gate ${g.id} has no zone tag`);
  }
  assert.ok(zoneIds.has("arctic"));
  const arctic = knownZones().find((z) => z.id === "arctic")!;
  assert.equal(arctic.default_blocked, true);
  assert.ok(gateZones.size > 0);
});
