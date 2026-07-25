/**
 * The bakery (spec §3). Runs offline, on a laptop or in CI; never ships.
 * Its only product is a versioned artifact plus a build report, and a failing
 * report blocks release — the bakery is its own gate (B6).
 *
 *   npm run bake            # 0.25°, writes artifact + report
 *   npm run bake -- --res 0.5 --dry-run
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BitMask,
  bytesToBase64,
  cellAt,
  centerOf,
  colLon,
  idxOf,
  ixOf,
  iyOf,
  makeGrid,
  nearestCell,
  rowLat,
  type GridSpec,
} from "@/lib/engine/routing/grid";
import { greatCircleNm } from "@/lib/engine/routing/geodesy";
import type { Calibration, Gate, PortSnap, RoutingArtifact, Zone } from "@/lib/engine/routing/types";
import { collectRings, markCoastal, rasterizeLand } from "./rasterize";
import { labelComponents } from "./components";
import { encodePng } from "./png";
import { verifyArtifact } from "./verify";
import { fitCalibration } from "./calibrate";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const CURATED = resolve(HERE, "curated");
const SRC = resolve(HERE, "data-src");
const BUILD = resolve(HERE, "build");
const OUT_TS = resolve(ROOT, "lib/engine/routing/data/routing-graph-v1.ts");

/** Ports further than this from navigable water are rejected, not silently moved. */
const SNAP_WARN_NM = 40;
const SNAP_REJECT_NM = 150;

/** Deterministic open-ocean seed used to identify the world-ocean component. */
const OCEAN_SEED: [number, number] = [40, -40];

/**
 * A water body must be at least this big to count as a trading basin, unless it
 * is explicitly named below. Without this floor a port whose declared position
 * lands in a one-cell raster puddle would "snap" successfully into a basin of
 * its own and then be unroutable to anywhere — a silent dead end, which is the
 * exact failure class this engine exists to make impossible.
 */
const MIN_BASIN_CELLS = 50;

/**
 * Inland basins we can name. Anything else keeps a generated id, so an
 * unexpected water body shows up in the report rather than posing as the ocean.
 */
const NAMED_BASINS: { id: string; lat: number; lon: number }[] = [
  { id: "caspian", lat: 42, lon: 51 },
  { id: "aral", lat: 45, lon: 59.5 },
  { id: "lake_superior", lat: 47.5, lon: -87.5 },
  { id: "lake_michigan", lat: 43.5, lon: -87.0 },
  { id: "lake_erie", lat: 42.2, lon: -81.0 },
];

interface Args {
  res: number;
  version: string;
  minorIslands: boolean;
  coastalRadius: number;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string, fallback?: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  return {
    res: Number(get("--res", "0.25")),
    version: get("--version", "1.0.0") as string,
    minorIslands: argv.includes("--minor-islands"),
    coastalRadius: Number(get("--coastal-radius", "1")),
    dryRun: argv.includes("--dry-run"),
  };
}

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));

/**
 * 4-connected chain of cells along a curated centreline. Bridging the diagonal
 * matters: without it a carve can look complete while leaving the basin
 * unreachable, because a diagonal-only link is not connectivity (the router
 * refuses diagonals whose shoulders are land).
 */
function chainCells(g: GridSpec, line: [number, number][]): number[] {
  const out: number[] = [];
  const push = (c: number) => {
    if (out.length === 0 || out[out.length - 1] !== c) out.push(c);
  };
  for (let i = 1; i < line.length; i++) {
    const [lat0, lon0] = line[i - 1];
    const [lat1, lon1] = line[i];
    const steps = Math.ceil(Math.max(Math.abs(lat1 - lat0), Math.abs(lon1 - lon0)) / (g.res / 8)) + 1;
    for (let s = 0; s <= steps; s++) {
      const f = s / steps;
      const c = cellAt(g, lat0 + (lat1 - lat0) * f, lon0 + (lon1 - lon0) * f);
      if (out.length) {
        const p = out[out.length - 1];
        const px = ixOf(g, p);
        const py = iyOf(g, p);
        const cx = ixOf(g, c);
        const cy = iyOf(g, c);
        if (px !== cx && py !== cy) push(idxOf(g, cx, py));
      }
      push(c);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const log: string[] = [];
  const say = (s: string) => {
    console.log(s);
    log.push(s);
  };

  const g = makeGrid(args.res);
  const nCells = g.nx * g.ny;
  say(`# Navore sea-routing bakery`);
  say(`grid ${args.res}° → ${g.nx}×${g.ny} = ${nCells.toLocaleString()} cells`);

  // ---- B1: land mask -----------------------------------------------------
  const landPath = resolve(SRC, "ne_10m_land.geojson");
  if (!existsSync(landPath)) {
    throw new Error(`missing ${landPath} — run \`npm run bake:fetch\` first`);
  }
  const ringSets = [collectRings(readJson(landPath))];
  let dataVintage = "ne10m-land";
  if (args.minorIslands) {
    ringSets.push(collectRings(readJson(resolve(SRC, "ne_10m_minor_islands.geojson"))));
    dataVintage = "ne10m-land+islands";
  }
  const t0 = Date.now();
  const { land, stats } = rasterizeLand(g, ringSets);
  say(
    `B1 land mask: ${stats.rings.toLocaleString()} rings, ${stats.vertices.toLocaleString()} vertices, ` +
      `${stats.landCells.toLocaleString()} land / ${stats.waterCells.toLocaleString()} water cells (${Date.now() - t0} ms)`,
  );
  if (stats.oddRows !== 0) throw new Error(`B1 FAILED: ${stats.oddRows} scanlines had odd crossing parity`);

  const water = new BitMask(nCells);
  for (let i = 0; i < nCells; i++) water.set(i, !land.get(i));

  // ---- B3a: carve raster-closed straits ----------------------------------
  const straitsDef = readJson(resolve(CURATED, "straits.json")).straits as {
    zone: string;
    name: string;
    why: string;
    centerline: [number, number][];
  }[];
  const carved_cells: { zone: string; cells: number[] }[] = [];
  let carvedTotal = 0;
  for (const s of straitsDef) {
    const chain = chainCells(g, s.centerline);
    let opened = 0;
    for (const c of chain) {
      if (!water.get(c)) {
        water.set(c, true);
        opened++;
      }
    }
    carvedTotal += opened;
    // Record the WHOLE chain, not just the cells that changed. The corridor is
    // the curated surface, and the land property test must forgive all of it: a
    // chain cell that was already water is still a sub-cell strait whose
    // centre-to-centre segments clip land at 1:10m.
    carved_cells.push({ zone: s.zone, cells: chain });
    say(`B3 carve ${s.zone.padEnd(18)} chain ${String(chain.length).padStart(3)} cells, opened ${opened}`);
  }
  say(`B3 carved ${carvedTotal} cells total — this is the entire natural-strait curation surface`);

  // ---- B2: components ---------------------------------------------------
  const comp = labelComponents(g, water);
  const oceanId = comp.label[cellAt(g, OCEAN_SEED[0], OCEAN_SEED[1])];
  if (oceanId < 0) throw new Error("B2 FAILED: ocean seed is not water");
  say(`B2 components: ${comp.sizes.length}, world ocean = #${oceanId} (${comp.sizes[oceanId].toLocaleString()} cells)`);

  const basinName = new Map<number, string>([[oceanId, "ocean"]]);
  for (const b of NAMED_BASINS) {
    const id = comp.label[cellAt(g, b.lat, b.lon)];
    if (id >= 0 && id !== oceanId) basinName.set(id, b.id);
  }

  // ---- decide which components are navigable ----------------------------
  // Keep the ocean, plus any basin a declared port or gate terminus sits in.
  // A Caspian port is a real port; its basin belongs in the mask, and whether a
  // given vessel can *get* there is a gate question, not a mask question.
  const portsDef = readJson(resolve(CURATED, "ports.json")).ports as {
    code: string;
    name: string;
    lat: number;
    lon: number;
    note?: string;
  }[];
  const gatesDef = readJson(resolve(CURATED, "gates.json")).gates as (Omit<
    Gate,
    "cell_a" | "cell_b" | "approach_a_nm" | "approach_b_nm" | "edge_nm"
  > & { terminus_a_name: string; terminus_b_name: string })[];

  // A component is a candidate basin only if it is the ocean, explicitly named,
  // or large enough to be real. Puddles are raster artifacts, not trade.
  const isBasin = (id: number) =>
    id >= 0 && (id === oceanId || basinName.has(id) || comp.sizes[id] >= MIN_BASIN_CELLS);
  const inBasin = (c: number) => water.get(c) && isBasin(comp.label[c]);

  const keep = new Set<number>([oceanId]);
  for (const p of portsDef) {
    const hit = nearestCell(g, inBasin, p.lat, p.lon);
    if (hit && hit.nm <= SNAP_REJECT_NM) keep.add(comp.label[hit.cell]);
  }
  for (const gate of gatesDef) {
    if (gate.disabled_reason) continue;
    for (const t of [gate.terminus_a, gate.terminus_b]) {
      const hit = nearestCell(g, inBasin, t[0], t[1]);
      if (hit) keep.add(comp.label[hit.cell]);
    }
  }

  const navigable = new BitMask(nCells);
  let navCount = 0;
  for (let i = 0; i < nCells; i++) {
    const l = comp.label[i];
    if (l >= 0 && keep.has(l)) {
      navigable.set(i, true);
      navCount++;
    }
  }
  const keptBasins = [...keep].map((id) => `${basinName.get(id) ?? `inland#${id}`}(${comp.sizes[id]})`);
  say(`navigable basins kept: ${keptBasins.join(", ")}`);
  say(`navigable cells: ${navCount.toLocaleString()} of ${stats.waterCells.toLocaleString()} water`);

  const isNav = (c: number) => navigable.get(c);

  // ---- B3b: gates -------------------------------------------------------
  const gates: Gate[] = [];
  const gateReport: string[] = [];
  for (const def of gatesDef) {
    if (def.disabled_reason) {
      gates.push({ ...def, cell_a: -1, cell_b: -1, approach_a_nm: 0, approach_b_nm: 0, edge_nm: 0 });
      gateReport.push(`| ${def.id} | — | — | DISABLED | ${def.disabled_reason.slice(0, 60)}… |`);
      continue;
    }
    const a = nearestCell(g, isNav, def.terminus_a[0], def.terminus_a[1]);
    const b = nearestCell(g, isNav, def.terminus_b[0], def.terminus_b[1]);
    if (!a || !b) throw new Error(`B3 FAILED: gate ${def.id} terminus does not snap to navigable water`);
    if (a.cell === b.cell) throw new Error(`B3 FAILED: gate ${def.id} termini snap to the same cell`);
    const edge_nm = a.nm + def.canal_nm + b.nm;
    // Admissibility guard: the heuristic assumes no edge is shorter than the
    // great-circle distance between its endpoints.
    const straight = greatCircleNm(centerOf(g, a.cell), centerOf(g, b.cell));
    if (edge_nm < straight - 1e-6) {
      throw new Error(
        `B3 FAILED: gate ${def.id} edge ${edge_nm.toFixed(1)} nm is shorter than the great circle between its cells ` +
          `(${straight.toFixed(1)} nm) — this breaks A* admissibility`,
      );
    }
    gates.push({
      ...def,
      cell_a: a.cell,
      cell_b: b.cell,
      approach_a_nm: round2(a.nm),
      approach_b_nm: round2(b.nm),
      edge_nm: round2(edge_nm),
    });
    const basinA = basinName.get(comp.label[a.cell]) ?? `inland#${comp.label[a.cell]}`;
    const basinB = basinName.get(comp.label[b.cell]) ?? `inland#${comp.label[b.cell]}`;
    gateReport.push(
      `| ${def.id} | ${basinA} → ${basinB} | ${def.canal_nm} | ${edge_nm.toFixed(1)} | ` +
        `draft ${def.max_draft_m ?? "—"} m, beam ${def.max_beam_m ?? "—"} m, ${def.default_open ? "open by default" : "needs declared dims"} |`,
    );
    say(
      `B3 gate ${def.id.padEnd(18)} ${basinA} → ${basinB}  canal ${def.canal_nm} nm + approaches ` +
        `${a.nm.toFixed(1)}/${b.nm.toFixed(1)} = ${edge_nm.toFixed(1)} nm`,
    );
  }

  // ---- coastal buffer (calibration leg classes only) --------------------
  const coastal = markCoastal(g, land, args.coastalRadius);
  for (let i = 0; i < nCells; i++) if (!navigable.get(i)) coastal.set(i, false);
  say(`coastal cells (radius ${args.coastalRadius}): ${coastal.count().toLocaleString()}`);

  // ---- ports ------------------------------------------------------------
  const ports: PortSnap[] = [];
  const rejected: string[] = [];
  const warned: string[] = [];
  const seen = new Set<string>();
  for (const p of portsDef) {
    if (seen.has(p.code)) throw new Error(`duplicate port code ${p.code} in ports.json`);
    seen.add(p.code);
    const hit = nearestCell(g, isNav, p.lat, p.lon);
    if (!hit || hit.nm > SNAP_REJECT_NM) {
      rejected.push(`${p.code} ${p.name} — nearest navigable water ${hit ? `${hit.nm.toFixed(0)} nm` : "not found"} away`);
      continue;
    }
    if (hit.nm > SNAP_WARN_NM) warned.push(`${p.code} ${p.name} snapped ${hit.nm.toFixed(0)} nm`);
    ports.push({
      code: p.code,
      name: p.name,
      lat: p.lat,
      lon: p.lon,
      cell: hit.cell,
      snap_nm: round2(hit.nm),
      basin: basinName.get(comp.label[hit.cell]) ?? `inland#${comp.label[hit.cell]}`,
    });
  }
  say(`ports: ${ports.length} snapped, ${warned.length} warned (>${SNAP_WARN_NM} nm), ${rejected.length} REJECTED (>${SNAP_REJECT_NM} nm)`);
  for (const r of rejected) say(`  REJECTED ${r}`);

  // ---- assemble artifact -------------------------------------------------
  const zones = readJson(resolve(CURATED, "zones.json")).zones as Zone[];
  const identity: Calibration = {
    global: 1,
    coastal: 1,
    open_ocean: 1,
    fitted_on: "identity (not yet fitted)",
    residual_median_pct: null,
    residual_max_pct: null,
  };

  const artifact: RoutingArtifact = {
    version: `${args.version}+${dataVintage}`,
    built_at: new Date().toISOString(),
    grid: { res: g.res, nx: g.nx, ny: g.ny },
    water_b64: bytesToBase64(navigable.bytes),
    coastal_b64: bytesToBase64(coastal.bytes),
    gates,
    zones,
    ports,
    calibration: identity,
    carved_cells,
    build: {
      source: `Natural Earth 1:10m (${dataVintage}, public domain)`,
      land_cells: stats.landCells,
      water_cells: stats.waterCells,
      ocean_cells: navCount,
      components: comp.sizes.length,
      carved_total: carvedTotal,
    },
  };

  // ---- B5: calibrate -----------------------------------------------------
  // Fitted before verification so the report measures the artifact that ships.
  const golden = readJson(resolve(CURATED, "golden.json"));
  const { Router } = await import("@/lib/engine/routing/router");
  const fit = fitCalibration(new Router(artifact), golden.pairs, golden.min_gated_pairs_for_leg_class_fit ?? 25);
  artifact.calibration = fit.calibration;
  for (const l of fit.log) say(l);

  // ---- B6: verify --------------------------------------------------------
  const verdict = await verifyArtifact(artifact, golden, { landRings: ringSets, say });

  mkdirSync(BUILD, { recursive: true });
  writeMaps(g, land, navigable, comp, oceanId);

  if (args.dryRun) {
    say(`\n--dry-run: artifact NOT written`);
  } else if (!verdict.pass) {
    say(`\nBUILD FAILED — artifact NOT written. ${verdict.failures.length} blocking failure(s).`);
  } else {
    mkdirSync(dirname(OUT_TS), { recursive: true });
    const json = JSON.stringify(artifact);
    writeFileSync(
      OUT_TS,
      [
        "/**",
        " * GENERATED FILE — do not edit by hand.",
        " * Produced by tools/routing-bakery/bake.ts. Rebuild with `npm run bake`.",
        ` * ${artifact.version} · built ${artifact.built_at}`,
        ` * ${artifact.build.source}`,
        " *",
        " * Shipped as a JSON string rather than an object literal: JSON.parse is",
        " * faster than parsing an equivalent literal, and it keeps the artifact",
        " * opaque to bundler transforms.",
        " */",
        "",
        `export const GRAPH_VERSION = ${JSON.stringify(artifact.version)};`,
        `export const ARTIFACT_JSON = ${JSON.stringify(json)};`,
        "",
      ].join("\n"),
    );
    writeFileSync(resolve(BUILD, `routing-graph-v${artifact.version}.json`), JSON.stringify(artifact, null, 1));
    say(`\nwrote ${OUT_TS} (${(json.length / 1024).toFixed(0)} KB JSON)`);
  }

  const report = [
    `# Sea-routing bakery report`,
    ``,
    `- artifact: \`${artifact.version}\``,
    `- built: ${artifact.built_at}`,
    `- source: ${artifact.build.source}`,
    `- verdict: **${verdict.pass ? "PASS" : "FAIL"}**`,
    ``,
    `## Calibration (B5)`,
    ``,
    `| factor | value |`,
    `|---|---|`,
    `| global | ${artifact.calibration.global} |`,
    `| coastal | ${artifact.calibration.coastal} |`,
    `| open_ocean | ${artifact.calibration.open_ocean} |`,
    `| residual median | ${artifact.calibration.residual_median_pct ?? "n/a"}% |`,
    `| residual max | ${artifact.calibration.residual_max_pct ?? "n/a"}% |`,
    ``,
    artifact.calibration.fitted_on,
    ``,
    `## Gates`,
    ``,
    `| gate | basins | canal nm | edge nm | limits |`,
    `|---|---|---|---|---|`,
    ...gateReport,
    ``,
    `## Ports`,
    ``,
    `${ports.length} snapped · ${warned.length} warned · ${rejected.length} rejected`,
    ``,
    ...(warned.length ? [`Warned (>${SNAP_WARN_NM} nm from navigable water):`, ``, ...warned.map((w) => `- ${w}`), ``] : []),
    ...(rejected.length
      ? [
          `Rejected (>${SNAP_REJECT_NM} nm — excluded from the artifact so a query throws instead of returning a fantasy distance):`,
          ``,
          ...rejected.map((r) => `- ${r}`),
          ``,
        ]
      : []),
    `## Build log`,
    ``,
    "```",
    ...log,
    "```",
    ``,
    `## Verification`,
    ``,
    ...verdict.report,
  ].join("\n");
  writeFileSync(resolve(BUILD, "build-report.md"), report);
  say(`wrote ${resolve(BUILD, "build-report.md")}`);

  if (!verdict.pass && !args.dryRun) process.exitCode = 1;
}

/** Diagnostic maps — a land mask is not reviewable as numbers. */
function writeMaps(
  g: GridSpec,
  land: BitMask,
  navigable: BitMask,
  comp: { label: Int32Array },
  oceanId: number,
): void {
  const W = Math.min(g.nx, 1440);
  const H = Math.min(g.ny, 720);
  const px = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const lat = 90 - ((y + 0.5) / H) * 180;
      const lon = -180 + ((x + 0.5) / W) * 360;
      const c = cellAt(g, lat, lon);
      px[y * W + x] = land.get(c) ? 1 : navigable.get(c) ? (comp.label[c] === oceanId ? 0 : 2) : 3;
    }
  }
  writeFileSync(
    resolve(BUILD, "mask.png"),
    encodePng(W, H, px, [
      [10, 40, 90], // ocean
      [220, 210, 180], // land
      [220, 90, 60], // navigable inland basin (Caspian &c)
      [70, 70, 80], // water excluded from the graph
    ]),
  );
}

const round2 = (n: number) => Math.round(n * 100) / 100;

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
