/**
 * X55.10 — the gazetteer is canonical; the artifact's remaining strongholds
 * migrate (X47.E2 wins). The pins:
 *
 *   1. range membership resolves from the gazetteer `ports` table (fake table
 *      drives it): members carry coordinates; a baseline (baked-artifact)
 *      member the gazetteer does not know is NAMED, never silently absent; a
 *      member the gazetteer keys differently is found by POSITION and the
 *      artifact code rides as an alias (matchCodes) for stored-code matching;
 *   2. the six rangeMemberPorts consumers ride the gazetteer path
 *      (behavioral where the harness allows, wiring pins per convention);
 *   3. the direct artifact reads (candidates, x40-lane, lane-run basinFor,
 *      ais/worker, ais/port-calls, calibration-fit, board-reroute) take
 *      identity from the gazetteer/baseline, never the live artifact;
 *   4. the artifact keeps exactly one job — ROUTABILITY (isRoutingPortCode)
 *      — no identity read of it survives outside that named exception;
 *   5. the X42.27 twice-yearly diff-upsert refresh note rides the canonical
 *      read (loadGazetteer).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  matchRange, rangeMembershipOf, rangeMembership, resolvePositionText, PORT_RANGES, ALIAS_JOIN_NM,
} from "../lib/engine/matching/ranges";
import {
  gazetteerIndexOf, loadGazetteer, gazetteerCached, coordsForCode, nameForCode,
  __resetGazetteerCache, __primeGazetteerCache, type GazetteerRow,
} from "../lib/engine/matching/gazetteer";
import { ARTIFACT_PORT_BASELINE, artifactBaselineByCode } from "../lib/engine/matching/artifact-port-baseline";
import { matchPortCode, isRoutingPortCode } from "../lib/engine/matching/candidates";
import { deterministicSplit, type SieveRow } from "../lib/discovery/sieve";
import { resolveDestinationDeterministic } from "../lib/pipeline/dest-resolve";
import { geoTargetOf, areaMatch } from "../lib/engine/matching/geo-match";
import { distanceFixToPort } from "../lib/ais/worker";
import { nearestPort } from "../lib/ais/port-calls";
import { toRegion } from "../lib/pipeline/calibration-fit";
import { reEntrantBasinAt } from "../lib/engine/matching/x40-config";

type Row = Record<string, unknown>;

/** A fake db covering BOTH query surfaces: the filtering chains
 *  (eq/in/ilike/maybeSingle) and the paged full-table read
 *  (select → order → range, PostgREST's inclusive range). */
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
        const re = new RegExp("^" + pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$", "i");
        ops.push((rs) => rs.filter((r) => re.test(String(r[c] ?? ""))));
        return b;
      };
      b.is = (c: string, v: unknown) => { ops.push((rs) => rs.filter((r) => (r[c] ?? null) === v)); return b; };
      b.order = () => b;
      b.range = (from: number, to: number) => { ops.push((rs) => rs.slice(from, to + 1)); return b; };
      b.limit = (n: number) => { ops.push((rs) => rs.slice(0, n)); return b; };
      b.maybeSingle = () => Promise.resolve({ data: apply()[0] ?? null, error: null });
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: apply(), error: null }).then(ok);
      return b;
    },
  };
  return { client, tables };
}

const WCI = PORT_RANGES.find((r) => r.key === "wci")!;
const BSEA = PORT_RANGES.find((r) => r.key === "black_sea")!;

/* ── 1. membership over the gazetteer ─────────────────────────────────── */

test("X55.10: range membership resolves from the gazetteer — members with coords, sorted codes", () => {
  const idx = gazetteerIndexOf([
    { code: "INMUN", name: "Mundra", lat: 22.73, lon: 69.72 },
    { code: "INKAN", name: "Kandla", lat: 22.92, lon: 70.12 },
    { code: "NLRTM", name: "Rotterdam", lat: 51.95, lon: 4.1 }, // outside the box
    { code: "INMUNGEOLESS", name: "geo-less", lat: null, lon: null } as never,
  ]);
  const m = rangeMembershipOf(WCI, idx);
  assert.deepEqual(m.codes, ["INKAN", "INMUN"], "exactly the in-box gazetteer rows with coordinates");
  assert.deepEqual(m.memberCoords["INMUN"], { lat: 22.73, lon: 69.72 }, "coordinates ride each member");
  assert.equal(m.unknown.length, 0, "both baseline WCI members known under their own codes");
  assert.equal(m.note, null);
});

test("X55.10: a baseline member the gazetteer does not know is NAMED — never silently absent", () => {
  // the gazetteer knows Mundra only — Kandla (baseline member) must be named
  const idx = gazetteerIndexOf([{ code: "INMUN", name: "Mundra", lat: 22.73, lon: 69.72 }]);
  const m = rangeMembershipOf(WCI, idx);
  assert.deepEqual(m.codes, ["INMUN"], "the known member stands");
  assert.ok(m.unknown.some((u) => u.code === "INKAN" && u.name === "Kandla"), "the dropped baseline member is named");
  assert.ok(m.note!.includes("INKAN (Kandla)"), "the note carries the name");
  assert.ok(m.note!.includes("never silently absent"), "the anti-shrink rule is stated");
});

test("X55.10: a member the gazetteer keys differently is found by POSITION — the artifact code rides as an alias", () => {
  // E2's class: the artifact's ROCND (Constanta, 44.15/28.70) sits in the
  // Black Sea box; the gazetteer keys the same berth ROCTA a few metres off
  const idx = gazetteerIndexOf([{ code: "ROCTA", name: "Constanța", lat: 44.151, lon: 28.701 }]);
  const m = rangeMembershipOf(BSEA, idx);
  assert.ok(m.codes.includes("ROCTA"), "the gazetteer member stands under ITS code");
  assert.equal(m.aliases["ROCND"], "ROCTA", "the artifact code aliases the gazetteer member (derived by position)");
  assert.ok(m.matchCodes.includes("ROCND") && m.matchCodes.includes("ROCTA"), "stored artifact-era codes still match");
  assert.ok(!m.unknown.some((u) => u.code === "ROCND"), "not 'unknown' — the gazetteer knows the place");
  assert.ok(ALIAS_JOIN_NM > 0, "the join threshold is a named constant");
});

test("X55.10: rangeMembership(db, range) reads the canonical gazetteer table, paged in full", async () => {
  __resetGazetteerCache();
  const db = fakeDb({
    ports: [
      { unlocode: "INMUN", name: "Mundra", geo: "(69.72,22.73)" },
      { unlocode: "INKAN", name: "Kandla", geo: "(70.12,22.92)" },
      { unlocode: "BRSSZ", name: "Santos", geo: "(-46.3,-23.99)" },
    ],
  });
  const m = await rangeMembership(db.client as never, WCI);
  assert.deepEqual(m.codes, ["INKAN", "INMUN"]);
  assert.equal(gazetteerCached()!.rows, 3, "the index is warm for the sync readers");
  __resetGazetteerCache();
});

test("X55.10: loadGazetteer refuses a non-terminating paged read (runaway guard, never a partial gazetteer)", async () => {
  __resetGazetteerCache();
  // a backend that ignores `range` returns a full page forever
  const thousand = Array.from({ length: 1000 }, (_, i) => ({ unlocode: `XX${String(i).padStart(3, "0")}`, name: `p${i}`, geo: "(10.0,50.0)" }));
  const stuck = {
    from: () => ({
      select: () => ({
        order: () => ({ range: () => Promise.resolve({ data: thousand, error: null }) }),
      }),
    }),
  };
  await assert.rejects(() => loadGazetteer(stuck as never), /did not terminate/);
  __resetGazetteerCache();
});

/* ── 2. the six consumers ride the gazetteer path ─────────────────────── */

test("X55.10 consumer 1 — resolvePositionText: the range rung is gazetteer-decided; a cold index never takes the artifact's answer", () => {
  const idx = gazetteerIndexOf([
    { code: "INKAN", name: "Kandla", lat: 22.92, lon: 70.12 },
    { code: "INMUN", name: "Mundra", lat: 22.73, lon: 69.72 },
  ]);
  const r = resolvePositionText("WCI", matchPortCode, idx);
  assert.ok(r && r.kind === "range");
  assert.deepEqual(r.codes, ["INKAN", "INMUN"]);
  assert.ok(r.memberCoords["INKAN"], "member coords ride for the funnel's coordinate-snap");
  // a cold/absent index: the range resolves to null (kept-and-flagged
  // upstream) — never to the demoted artifact's member set
  assert.equal(resolvePositionText("WCI", matchPortCode, null), null);
  // a port text is untouched by the range rung
  const p = resolvePositionText("Santos", matchPortCode, idx);
  assert.ok(p && p.kind === "port" && p.code === "BRSSZ");
});

test("X55.10 consumer 2 — deterministicSplit: membership from the gazetteer, aliases match stored artifact-era codes, cold index goes to the sieve NAMED", () => {
  const rows: SieveRow[] = [
    { source: "own", imo: 1, vessel_name: "A", vessel_class: null, dwt: 30000, open_port: "INMUN", open_date: null }, // gazetteer member
    { source: "own", imo: 2, vessel_name: "B", vessel_class: null, dwt: 30000, open_port: "BRSSZ", open_date: null }, // outside the range
    { source: "own", imo: 3, vessel_name: "C", vessel_class: null, dwt: 30000, open_port: "INKAN", open_date: null }, // artifact-era stored code — the gazetteer keys Kandla differently below
  ];
  const idx = gazetteerIndexOf([
    { code: "INMUN", name: "Mundra", lat: 22.73, lon: 69.72 },
    // the gazetteer keys Kandla "INKANX", 2 nm off the baseline position —
    // the alias join must still match a stored INKAN
    { code: "INKANX", name: "Kandla", lat: 22.93, lon: 70.13 },
  ]);
  const split = deterministicSplit(rows, { load_area: "WCI" }, idx);
  assert.equal(split.deterministic_fits.length, 2, "the gazetteer member AND the aliased artifact-era code fit");
  assert.equal(split.to_sieve.length, 1, "Santos is outside WCI");
  assert.equal(split.to_sieve[0].open_port, "BRSSZ");
  // a KNOWN range with a cold index: unjudgeable deterministically, named —
  // never the demoted artifact's member set
  const cold = deterministicSplit(rows, { load_area: "WCI" }, null);
  assert.equal(cold.deterministic_fits.length, 0);
  assert.ok(cold.to_sieve.length === 3);
  assert.ok([...cold.drop_reasons.values()][0].includes("gazetteer index is not warm"), "the degradation is named");
  // a zero-member range (a curation/gazetteer bug) is loud too — never
  // "every row outside the area"
  const empty = deterministicSplit(rows, { load_area: "WCI" }, gazetteerIndexOf([]));
  assert.equal(empty.deterministic_fits.length, 0);
  assert.ok([...empty.drop_reasons.values()][0].includes("NO member with coordinates"), "zero members named, not a silent empty fit");
});

test("X55.10 consumer 3 — dest-resolve: the range rung counts gazetteer members and names unknowns, zero model calls", async () => {
  __resetGazetteerCache();
  const db = fakeDb({
    ports: [{ unlocode: "BRSSZ", name: "Santos", geo: "(-46.3,-23.99)" }],
  });
  const r = await resolveDestinationDeterministic(db.client as never, "ECSA");
  assert.equal(r.resolved_by, "range");
  assert.equal(r.code, null, "a range is not a port");
  assert.ok(r.note!.includes("membership claim over 1 gazetteer port"), "the member count is the gazetteer's");
  assert.ok(r.note!.includes("never silently absent"), "the baseline members the one-row gazetteer lacks are named");
  __resetGazetteerCache();
});

test("X55.10 consumer 4 — register_order (dispatch): the range branch reads rangeMembership(db, …), the artifact membership is gone", () => {
  const src = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
  assert.ok(src.includes("await rangeMembership(db, rangeMatch)"), "registration resolves range members from the gazetteer");
  assert.ok(!/rangeMemberPorts/.test(src), "the artifact membership call is gone from dispatch");
  assert.ok(src.includes("member_coords"), "member coordinates ride the order's terms for the coordinate-snap");
});

test("X55.10 consumers 5+6 — the copilot registry's tonnage_search and port_call_history read rangeMembership(ctx.db, …)", () => {
  const src = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
  assert.ok((src.match(/await rangeMembership\(ctx\.db, range\)/g) ?? []).length === 2, "both capabilities consume the gazetteer membership");
  assert.ok(!/rangeMemberPorts/.test(src), "the artifact membership call is gone from the registry");
  assert.ok(src.includes("matchCodes"), "stored artifact-era codes match through the alias keys");
});

test("X55.10 consumer 7 (geo-match): geoTargetOf's range rung is gazetteer-decided and areaMatch proximities ride gazetteer coords", () => {
  __resetGazetteerCache();
  const rows: GazetteerRow[] = [
    { code: "ROCTA", name: "Constanța", lat: 44.151, lon: 28.701 }, // Constanta under the gazetteer's own key
  ];
  __primeGazetteerCache(rows);
  const idx = gazetteerIndexOf(rows);
  const open = geoTargetOf("Black Sea", new Map(), idx);
  assert.ok(open && open.via === "range" && open.codes.has("ROCTA"), "the range resolves its gazetteer member");
  assert.ok(open.codes.has("ROCND"), "the artifact-era alias key matches stored codes");
  // the match fires on the CODE INTERSECTION — the alias key (ROCND) sits in
  // the range's matchCodes, so the stored artifact-era code matches its own
  // gazetteer member directly (the E2 win, pinned)
  const load = geoTargetOf("constanta", new Map(), idx);
  assert.ok(load && load.via === "port" && load.codes.has("ROCND"));
  const direct = areaMatch(load, open);
  assert.equal(direct.match, true);
  assert.ok(direct.basis.includes("∈ load side"), `the alias key made it a direct hit: ${direct.basis}`);
  // and the 250 nm coastal rule rides gazetteer/baseline coords: an open
  // target carrying ONLY the gazetteer code (no alias key) still matches —
  // coordsOf(ROCTA) from the warm gazetteer, coordsOf(ROCND) from the baseline
  const openCodeOnly = { codes: new Set(["ROCTA"]), via: "range" as const, label: "black sea" };
  const prox = areaMatch(load, openCodeOnly);
  assert.equal(prox.match, true);
  assert.ok(prox.basis.includes("coastal rule"), `proximity via gazetteer/baseline coords: ${prox.basis}`);
  __resetGazetteerCache();
});

/* ── 3. the direct artifact reads migrated ────────────────────────────── */

test("X55.10: candidates.ts — the name index rides the demoted baseline, never the live artifact; isRoutingPortCode stays the routability exception", () => {
  const src = readFileSync(new URL("../lib/engine/matching/candidates.ts", import.meta.url), "utf8");
  assert.ok(!/for \(const p of knownPorts\(\)\)/.test(src), "the name index no longer walks the routing artifact");
  assert.ok(src.includes("ARTIFACT_PORT_BASELINE"), "the demoted code-alias map backs the sync name index");
  assert.ok(src.includes("new Set(knownPorts().map((p) => p.code))"), "isRoutingPortCode keeps the baked-graph read — routability is the artifact's one job");
  // behavioral: the alias map answers identity exactly as the artifact did
  assert.equal(matchPortCode("santos"), "BRSSZ");
  assert.equal(matchPortCode("Constanta"), "ROCND");
  assert.equal(isRoutingPortCode("BRSSZ"), true);
  assert.equal(isRoutingPortCode("GIBBERISH"), false);
});

test("X55.10: x40-lane's POL-coords fallback reads the gazetteer index (baseline covers artifact-era codes), never the artifact", () => {
  const src = readFileSync(new URL("../lib/engine/matching/x40-lane.ts", import.meta.url), "utf8");
  assert.ok(!/knownPorts/.test(src), "no artifact read survives in the lane");
  assert.ok(src.includes("coordsForCode(gazetteerCached(), order.load_port)"), "the fallback is the canonical read");
  // behavioral: cold cache, artifact-era code → the frozen baseline answers
  __resetGazetteerCache();
  const rt = coordsForCode(gazetteerCached(), "NLRTM");
  assert.ok(rt && Math.abs(rt.lat - 51.95) < 0.01, "the baseline covers artifact-era codes when cold");
  // warm cache, gazetteer-only code the artifact never carried
  __primeGazetteerCache([{ code: "TNBIZ", name: "Bizerte", lat: 37.27, lon: 9.87 }]);
  assert.deepEqual(coordsForCode(gazetteerCached(), "TNBIZ"), { lat: 37.27, lon: 9.87 }, "the gazetteer answers first");
  __resetGazetteerCache();
});

test("X55.10: lane-run's basinFor derives the basin from gazetteer coords in the check's own vocabulary (the artifact's ocean/caspian never matched)", () => {
  const src = readFileSync(new URL("../lib/engine/matching/lane-run.ts", import.meta.url), "utf8");
  assert.ok(!/knownPorts/.test(src), "no artifact read survives in lane-run");
  assert.ok(src.includes("reEntrantBasinAt"), "the re-entrant basin is coord-derived");
  // behavioral: the check's vocabulary over real positions
  assert.equal(reEntrantBasinAt(44.15, 28.7), "bsea", "Constanța → the Black Sea basin");
  assert.equal(reEntrantBasinAt(36.6, 36.15), "med", "Iskenderun → the Mediterranean basin");
  assert.equal(reEntrantBasinAt(51.95, 4.1), null, "Rotterdam is in neither — null, never a guess");
  // the artifact-era code path: baseline coords feed the classification
  __resetGazetteerCache();
  const c = coordsForCode(gazetteerCached(), "TRISK");
  assert.ok(c && reEntrantBasinAt(c.lat, c.lon) === "med", "TRISK classifies med from the baseline while cold");
});

test("X55.10: ais/worker's distanceFixToPort — identity from the gazetteer/baseline, routability from the router (coordinate-snap for gazetteer-only codes)", () => {
  __resetGazetteerCache();
  // artifact-era code, cold cache: the baseline carries the coords — the same
  // sea distance the artifact answered
  const nm = distanceFixToPort({ lat: -24.0, lon: -46.3 }, "BRSSZ");
  assert.ok(nm > 0 && nm < 200, `offshore fix near Santos: tens of nm, got ${nm}`);
  // a gazetteer-only claimed code routes by coordinate-snap now — it used to
  // throw "unknown to the routing artifact"
  __primeGazetteerCache([{ code: "TNBIZ", name: "Bizerte", lat: 37.27, lon: 9.87 }]);
  const biz = distanceFixToPort({ lat: 37.4, lon: 9.8 }, "TNBIZ");
  assert.ok(biz > 0 && biz < 100, `the snap routes a code the baked graph never heard, got ${biz}`);
  // genuinely unknown: loud, named, never a guessed position
  assert.throws(() => distanceFixToPort({ lat: 0, lon: 0 }, "XXXXX"), /unknown to the gazetteer and the alias baseline/);
  __resetGazetteerCache();
});

test("X55.10: port-calls' attribution index is the gazetteer's — a gazetteer-only berth attributes correctly; cold throws NAMED", () => {
  __resetGazetteerCache();
  assert.throws(() => nearestPort(-23.96, -46.3), /attribution index is cold/, "a missing warm is a wiring bug, named");
  __primeGazetteerCache([
    { code: "BRSSZ", name: "Santos", lat: -23.99, lon: -46.3 },
    // a berth the artifact never carried — attribution lands on it now
    { code: "BRFOR", name: "Fortaleza", lat: -3.71, lon: -38.47 },
  ]);
  assert.equal(nearestPort(-23.97, -46.32)?.code, "BRSSZ", "the gazetteer set attributes Santos");
  assert.equal(nearestPort(-3.72, -38.48)?.code, "BRFOR", "a gazetteer-only port attributes (the E2 win)");
  assert.equal(nearestPort(0, 0), null, "mid-ocean is no port call");
  __resetGazetteerCache();
});

test("X55.10: calibration-fit's UN/LOCODE→basin rung reads the gazetteer's name; cold falls to the frozen baseline", () => {
  __resetGazetteerCache();
  assert.equal(toRegion("BRSSZ"), "ECSA", "cold cache: the alias baseline covers the artifact-era code");
  __primeGazetteerCache([{ code: "TNSFX", name: "Sfax", lat: 34.74, lon: 10.76 }]);
  assert.equal(toRegion("TNSFX"), "Med", "a gazetteer-only code resolves through the gazetteer's name");
  __resetGazetteerCache();
  assert.equal(toRegion("TNSFX"), null, "cold + gazetteer-only → null, never a guess");
});

test("X55.10: board-reroute and reachability take POL coords from the gazetteer/baseline, never the live artifact", () => {
  const br = readFileSync(new URL("../lib/engine/matching/board-reroute.ts", import.meta.url), "utf8");
  assert.ok(!/knownPorts/.test(br) && br.includes("loadGazetteer(db)"), "board-reroute's POL fallback is the gazetteer read");
  const reach = readFileSync(new URL("../lib/ais/reachability.ts", import.meta.url), "utf8");
  assert.ok(!/loadArtifact/.test(reach), "reachability no longer reads the artifact");
  assert.ok(reach.indexOf('from("ports")') < reach.indexOf("portCoords(code)"), "portCoordsAny asks the gazetteer FIRST, the baseline is the fallback");
  // behavioral: the baseline answers exactly what the artifact answered
  assert.deepEqual(artifactBaselineByCode("MAJFL"), ARTIFACT_PORT_BASELINE.find((p) => p.code === "MAJFL")!);
});

/* ── 4. the artifact keeps exactly one job: routability ───────────────── */

test("X55.10: no identity read of the routing artifact survives outside the named exception", () => {
  // the named exception: isRoutingPortCode (candidates.ts) — the baked-graph
  // membership question. Every other knownPorts()/loadArtifact().ports read
  // in lib/ and app/ is an identity read and must not exist.
  const candidatesSrc = readFileSync(new URL("../lib/engine/matching/candidates.ts", import.meta.url), "utf8");
  const calls = [...candidatesSrc.matchAll(/knownPorts\(\)/g)];
  assert.equal(calls.length, 1, "candidates.ts reads the artifact exactly once — the routability set");
  for (const f of [
    "ranges.ts", "geo-match.ts", "pool.ts", "x40-lane.ts", "lane-run.ts",
    "board-reroute.ts",
  ]) {
    const src = readFileSync(new URL(`../lib/engine/matching/${f}`, import.meta.url), "utf8");
    assert.ok(!/knownPorts|loadArtifact/.test(src), `${f} carries no artifact read`);
  }
  for (const f of ["worker.ts", "port-calls.ts", "history.ts", "reachability.ts"]) {
    const src = readFileSync(new URL(`../lib/ais/${f}`, import.meta.url), "utf8");
    assert.ok(!/knownPorts|loadArtifact/.test(src), `ais/${f} carries no artifact read`);
  }
  for (const f of ["dest-resolve.ts", "calibration-fit.ts"]) {
    const src = readFileSync(new URL(`../lib/pipeline/${f}`, import.meta.url), "utf8");
    assert.ok(!/knownPorts|loadArtifact/.test(src), `pipeline/${f} carries no artifact read`);
  }
  for (const f of ["sieve.ts"]) {
    const src = readFileSync(new URL(`../lib/discovery/${f}`, import.meta.url), "utf8");
    assert.ok(!/knownPorts|loadArtifact/.test(src), `discovery/${f} carries no artifact read`);
  }
  const registry = readFileSync(new URL("../lib/copilot/registry.ts", import.meta.url), "utf8");
  assert.ok(!/knownPorts|loadArtifact/.test(registry), "the copilot registry carries no artifact read");
  const dispatch = readFileSync(new URL("../lib/mcp/dispatch.ts", import.meta.url), "utf8");
  assert.ok(!/knownPorts|loadArtifact/.test(dispatch), "mcp dispatch carries no artifact read");
  const laytime = readFileSync(new URL("../app/api/engine/laytime/claim/route.ts", import.meta.url), "utf8");
  assert.ok(!/knownPorts|loadArtifact/.test(laytime), "the laytime claim route carries no artifact read");
});

/* ── 5. the standing refresh rides the canonical read ─────────────────── */

test("X55.10: the X42.27 twice-yearly diff-upsert refresh note rides loadGazetteer", () => {
  const src = readFileSync(new URL("../lib/engine/matching/gazetteer.ts", import.meta.url), "utf8");
  assert.ok(/X42\.27/.test(src) && /twice-yearly/.test(src) && /diff-upsert/.test(src), "the standing refresh is documented where the canonical read lives");
});

/* ── 6. the demoted baseline is exactly the artifact's port table ─────── */

test("X55.10: the baseline is the frozen 178-port extract — name lookup answers as the artifact did", () => {
  assert.equal(ARTIFACT_PORT_BASELINE.length, 178, "the demotion covers the whole baked port table");
  assert.ok(nameForCode(null, "BRSSZ") === "Santos", "code→name from the baseline, cold cache");
  assert.equal(matchRange("WCI")?.key, "wci", "the grammar itself is untouched");
});
